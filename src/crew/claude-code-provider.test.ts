import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelRequest, ModelToolSchema } from "@future-agi/omega-core";
import { afterEach, describe, expect, it } from "vitest";
import { UsageLimitPause } from "../scribe/report.ts";
import {
  buildClaudePrompt,
  checkClaudeSignIn,
  claudeChildEnv,
  createClaudeCodeProvider,
  extractToolCalls,
  findClaude,
  parseClaudeStreamLine,
  STRIPPED_ENV,
} from "./claude-code-provider.ts";

const FAKE = fileURLToPath(new URL("../testing/fake-claude.ts", import.meta.url));
const SOURCE = fileURLToPath(new URL("./claude-code-provider.ts", import.meta.url));
const HANDOFF: ModelToolSchema = { name: "omega_handoff", description: "Hand off.", inputSchema: { type: "object", properties: { agent: { type: "string" } } } };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fake `claude` in its own folder, answering as `mode` says, with a HOME whose credential files nobody may read. */
function fakeClaude(mode: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "kk-fake-claude-"));
  dirs.push(dir);
  writeFileSync(join(dir, "mode.json"), JSON.stringify(mode));
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "${dir}" "$@"\n`);
  chmodSync(bin, 0o755);
  const home = join(dir, "home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  for (const file of [join(home, ".claude", ".credentials.json"), join(home, ".claude.json")]) {
    writeFileSync(file, "{}");
    chmodSync(file, 0o000);
  }
  const env = {
    HOME: home,
    USER: "operator",
    PATH: "/usr/bin:/bin",
    ANTHROPIC_API_KEY: "sk-ant-planted-0123456789abcdef",
    ANTHROPIC_BASE_URL: "https://elsewhere.invalid",
    CLAUDE_CODE_OAUTH_TOKEN: "planted-oauth-token-0123456789",
    ANTHROPIC_AUTH_TOKEN: "planted-auth-token-0123456789",
    CLAUDECODE: "1",
    GITHUB_TOKEN: "ghp_planted0123456789abcdefghij",
  };
  const calls = (): { args: string[]; env: Record<string, string>; cwd: string; stdin: string }[] =>
    readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as never);
  return { bin, env, calls };
}

const request = (tools: ModelToolSchema[] = []): ModelRequest =>
  ({
    agent: { id: "historian", name: "Historian", model: "claude-code:claude-opus-5-5" },
    messages: [
      { role: "system", content: "You are the Historian." },
      { role: "user", content: "The packet, with <untrusted-source> data." },
    ],
    tools,
    modalities: ["text"],
  }) as unknown as ModelRequest;

describe("the Claude Code provider, against a fake claude", () => {
  it("runs claude -p with no tools, the chosen model and the prompt on stdin, and returns its text", async () => {
    const fake = fakeClaude({ kind: "ok", text: '{"ok":true}' });
    const provider = createClaudeCodeProvider({ model: "claude-opus-5-5", claudePath: fake.bin, env: fake.env });
    expect(provider.id).toBe("claude-code:claude-opus-5-5");
    const response = await provider.generate(request());
    expect(response.content).toBe('{"ok":true}');
    expect(response.toolCalls).toBeUndefined();
    expect(response.usage).toEqual({ inputTokens: 13, outputTokens: 5, totalTokens: 18 });
    expect(provider.lastModel).toBe("claude-opus-5-5");
    const [call] = fake.calls();
    expect(call?.args.slice(0, 4)).toEqual(["-p", "--output-format", "stream-json", "--verbose"]);
    expect(call?.args).toEqual(expect.arrayContaining(["--tools", "", "--strict-mcp-config", "--setting-sources", "--no-session-persistence", "--model", "claude-opus-5-5"]));
    expect(call?.args.at(-1)).toBe("--append-system-prompt=You are the Historian.");
    expect(call?.stdin).toBe("The packet, with <untrusted-source> data.");
    // An empty folder of its own, removed afterwards.
    expect(call?.cwd).toMatch(/kk-claude-/);
  });

  it("removes the API-key, base-URL and OAuth-token variables, passes only a short list, and adds the registry's token", async () => {
    const fake = fakeClaude({ kind: "ok", text: "fine" });
    const tracked: string[] = [];
    const provider = createClaudeCodeProvider({
      model: "claude-sonnet-5-5",
      claudePath: fake.bin,
      env: fake.env,
      track: async (work) => {
        tracked.push("start");
        const result = await work({ KEEPER_RUN_TOKEN: "token-1" });
        tracked.push("end");
        return result;
      },
    });
    await provider.generate(request());
    const env = fake.calls()[0]?.env ?? {};
    for (const name of [...STRIPPED_ENV, "GITHUB_TOKEN"]) expect(env[name]).toBeUndefined();
    expect(env["HOME"]).toBe(fake.env.HOME);
    expect(env["KEEPER_RUN_TOKEN"]).toBe("token-1");
    expect(tracked).toEqual(["start", "end"]);
    expect(claudeChildEnv({ PATH: "/bin", ANTHROPIC_API_KEY: "x" }, { CLAUDE_CODE_OAUTH_TOKEN: "y" })).toEqual({ PATH: "/bin" });
  });

  it("touches no credential path: nothing it passes names one, unreadable credential files do not matter, and the code reads no file", async () => {
    const fake = fakeClaude({ kind: "ok", text: "fine" });
    await createClaudeCodeProvider({ model: "claude-opus-5-5", claudePath: fake.bin, env: fake.env }).generate(request());
    expect(await checkClaudeSignIn(fake.bin, fake.env)).toEqual({ ok: true, authMethod: "claude.ai", subscriptionType: "max" });
    const passed = JSON.stringify(fake.calls().map(({ args, env }) => ({ args, env })));
    expect(passed).not.toMatch(/credentials|Keychains|planted/i);
    const source = readFileSync(SOURCE, "utf8");
    expect(source).not.toMatch(/readFile|\.credentials|Keychains|createReadStream/);
  });

  it("turns a <tool_call> line for an offered tool into an Omega tool call, and leaves an unknown one as text", async () => {
    const fake = fakeClaude({ kind: "ok", text: '{"itemId":"x"}\n<tool_call>{"name":"omega_handoff","arguments":{"agent":"skeptic","reason":"check"}}</tool_call>' });
    const response = await createClaudeCodeProvider({ model: "claude-opus-5-5", claudePath: fake.bin, env: fake.env }).generate(request([HANDOFF]));
    expect(response.content).toBe('{"itemId":"x"}');
    expect(response.toolCalls).toEqual([{ id: "claude-code-call-1", name: "omega_handoff", arguments: { agent: "skeptic", reason: "check" } }]);
    expect(fake.calls()[0]?.args.at(-1)).toContain("- omega_handoff: Hand off.");
    const unknown = extractToolCalls('hi <tool_call>{"name":"rm_rf","arguments":{}}</tool_call>', [HANDOFF]);
    expect(unknown.toolCalls).toEqual([]);
    expect(unknown.content).toContain("rm_rf");
    expect(extractToolCalls("<tool_call>not json</tool_call>", [HANDOFF]).toolCalls).toEqual([]);
  });

  it("reports an error result, a crash and a timeout as errors", async () => {
    const error = fakeClaude({ kind: "error" });
    await expect(createClaudeCodeProvider({ model: "m", claudePath: error.bin, env: error.env }).generate(request())).rejects.toThrow(/Something went wrong/);
    const crash = fakeClaude({ kind: "crash" });
    await expect(createClaudeCodeProvider({ model: "m", claudePath: crash.bin, env: crash.env }).generate(request())).rejects.toThrow(/exited 3: fatal: something broke/);
    const hang = fakeClaude({ kind: "hang" });
    await expect(createClaudeCodeProvider({ model: "m", claudePath: hang.bin, env: hang.env, timeoutMs: 300 }).generate(request())).rejects.toThrow(/longer than 300 ms/);
  });

  it("treats a plan usage limit as a pause with its reset time, from Claude Code's rate-limit event or its message", async () => {
    const event = fakeClaude({ kind: "limit-event" });
    const provider = createClaudeCodeProvider({ model: "m", claudePath: event.bin, env: event.env });
    const thrown = await provider.generate(request()).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(UsageLimitPause);
    expect(provider.lastPause?.resumeAt).toBe(new Date(1797854400 * 1000).toISOString());
    const text = fakeClaude({ kind: "limit-text" });
    const other = createClaudeCodeProvider({ model: "m", claudePath: text.bin, env: text.env });
    await expect(other.generate(request())).rejects.toBeInstanceOf(UsageLimitPause);
    expect(other.lastPause?.resumeAt).toBe(new Date(1797858000 * 1000).toISOString());
  });

  it("checks sign-in with claude auth status --json, and says plainly when it is missing or signed out", async () => {
    const signedOut = fakeClaude({ kind: "ok", loggedIn: false });
    expect(await checkClaudeSignIn(signedOut.bin, signedOut.env)).toEqual({ ok: false, reason: expect.stringContaining("not signed in") as string });
    expect(signedOut.calls()[0]?.args).toEqual(["auth", "status", "--json"]);
    expect(await checkClaudeSignIn(undefined, {})).toMatchObject({ ok: false, reason: expect.stringContaining("not found") as string });
    expect(findClaude({ PATH: "/nonexistent", HOME: "/nonexistent" })).toBeUndefined();
    expect(findClaude({}, signedOut.bin)).toBe(signedOut.bin);
    expect(findClaude({}, "/nonexistent/claude")).toBeUndefined();
  });

  it("refuses a model name that could be read as a flag", () => {
    expect(() => createClaudeCodeProvider({ model: "--dangerously-skip-permissions", claudePath: "/bin/true", env: {} })).toThrow(/model name/);
  });
});

describe("parsing and prompts", () => {
  it("parses the stream-json lines it needs and skips everything else", () => {
    expect(parseClaudeStreamLine('{"type":"system","session_id":"s","model":"m"}')).toEqual({ kind: "session", sessionId: "s", model: "m" });
    expect(parseClaudeStreamLine('{"type":"assistant","message":{"model":"m","content":[{"type":"thinking"},{"type":"text","text":"a"},{"type":"text","text":"b"}]}}')).toEqual({ kind: "assistant", text: "ab", model: "m" });
    expect(parseClaudeStreamLine('{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":5}}')).toEqual({ kind: "rate-limit", status: "rejected", resetsAt: 5 });
    expect(parseClaudeStreamLine('{"type":"result","subtype":"error_max_turns","errors":["x",1]}')).toEqual({ kind: "result", isError: true, subtype: "error_max_turns", errors: ["x"] });
    for (const line of ["", "not json", "[1]", '{"type":"user"}', '{"type":"assistant","message":{"content":"x"}}', "{broken"]) expect(parseClaudeStreamLine(line)).toBeUndefined();
  });

  it("shows a handoff transcript to the next agent, earlier tool calls included", () => {
    const built = buildClaudePrompt({
      messages: [
        { role: "system", content: "You are the Skeptic." },
        { role: "user", content: "packet" },
        { role: "assistant", content: '{"dossier":1}', toolCalls: [{ id: "c1", name: "omega_handoff", arguments: { agent: "skeptic" } }] },
        { role: "tool", name: "omega_handoff", toolCallId: "c1", content: '{"ok":true}' },
        { role: "user", content: "Continue this task." },
      ],
      tools: [],
    });
    expect(built.system).toBe("You are the Skeptic.");
    expect(built.prompt).toBe(
      'User:\npacket\n\nAssistant:\n{"dossier":1}\n<tool_call>{"name":"omega_handoff","arguments":{"agent":"skeptic"}}</tool_call>\n\nTool result (omega_handoff):\n{"ok":true}\n\nUser:\nContinue this task.',
    );
  });
});
