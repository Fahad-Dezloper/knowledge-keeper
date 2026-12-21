/**
 * An Omega model provider that runs the operator's own, unmodified `claude` CLI headlessly, so the crew's
 * agents use the operator's Claude Code sign-in (SPEC section 2, "Models"). Modelled on Omega v1.7.0's
 * `packages/cli/src/chat/claude-code-backend.ts`.
 *
 * - Each model call is one `claude -p --output-format stream-json --verbose` run with every built-in tool,
 *   MCP server and settings file turned off: the agent can only answer with text.
 * - The prompt goes in on stdin. The system prompt goes in with `--append-system-prompt`.
 * - Omega's own tools (here only `omega_handoff` matters) are offered in the system prompt as a text
 *   protocol: the model ends its reply with `<tool_call>{...}</tool_call>`, and only tools Omega offered in
 *   this request are accepted. Omega then routes the handoff itself.
 * - Credentials: this module never reads, copies, stores or logs a Claude token or credential file. It
 *   only starts the binary. The child gets a short list of variables, and the API-key and OAuth-token
 *   variables are removed, so the sign-in, not a key, pays.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { ContentPart, Message, ModelProvider, ModelRequest, ModelResponse, ModelToolSchema, ModelUsage, ToolCall } from "@future-agi/omega-core";
import { runCommand, type RunCommand } from "../command.ts";
import { usageLimitFromText, type UsageLimitPause } from "../scribe/report.ts";
import { replaceBlocks } from "../text.ts";

export const CLAUDE_CODE_PROVIDER = "claude-code";

/** Never passed to `claude` on this route: each would make it bill a key or another endpoint instead of the sign-in. */
export const STRIPPED_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDECODE"] as const;

/** The only host variables the child sees. A token variable of the process registry is added to these. */
export const PASSED_ENV = ["HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "SHELL", "CLAUDE_CONFIG_DIR"] as const;

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

/** A copy with only the passed variables, plus `extra`, and never a stripped one. */
export function claudeChildEnv(env: Readonly<Record<string, string | undefined>>, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  const child: Record<string, string> = {};
  for (const name of PASSED_ENV) {
    const value = env[name];
    if (value !== undefined && value !== "") child[name] = value;
  }
  Object.assign(child, extra);
  for (const name of STRIPPED_ENV) Reflect.deleteProperty(child, name);
  return child;
}

/** `explicit`, or `claude` on PATH, or `~/.local/bin/claude`, where Claude Code installs itself. */
export function findClaude(env: Readonly<Record<string, string | undefined>>, explicit?: string): string | undefined {
  const isFile = (path: string): boolean => existsSync(path) && statSync(path).isFile();
  if (explicit !== undefined && explicit !== "") return isFile(explicit) ? explicit : undefined;
  for (const dir of (env["PATH"] ?? "").split(delimiter).filter(Boolean)) {
    if (isFile(join(dir, "claude"))) return join(dir, "claude");
  }
  const local = join(env["HOME"] ?? homedir(), ".local", "bin", "claude");
  return isFile(local) ? local : undefined;
}

export type ClaudeSignIn =
  | { readonly ok: true; readonly authMethod?: string; readonly subscriptionType?: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Asks `claude auth status --json` whether the operator is signed in. Only `loggedIn`, `authMethod` and
 * `subscriptionType` are read from its answer; nothing else is kept or printed.
 */
export async function checkClaudeSignIn(claudePath: string | undefined, env: Readonly<Record<string, string | undefined>>, run: RunCommand = runCommand): Promise<ClaudeSignIn> {
  if (claudePath === undefined) return { ok: false, reason: "Claude Code was not found: install it, or set KEEPER_CLAUDE_BIN to the `claude` binary" };
  let stdout: string;
  try {
    stdout = (await run(claudePath, ["auth", "status", "--json"], { env: claudeChildEnv(env), timeoutMs: 20_000 })).stdout;
  } catch (error) {
    return { ok: false, reason: `Claude Code could not be started: ${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}` };
  }
  let status: Record<string, unknown>;
  try {
    status = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "`claude auth status --json` did not answer with JSON" };
  }
  if (status["loggedIn"] !== true) return { ok: false, reason: "Claude Code is not signed in: run `claude` once and sign in" };
  const text = (key: string): string | undefined => (typeof status[key] === "string" ? status[key] : undefined);
  const authMethod = text("authMethod");
  const subscriptionType = text("subscriptionType");
  return { ok: true, ...(authMethod === undefined ? {} : { authMethod }), ...(subscriptionType === undefined ? {} : { subscriptionType }) };
}

// ---- One stream-json line ----

export type ClaudeStreamEvent =
  | { readonly kind: "session"; readonly sessionId: string; readonly model?: string }
  | { readonly kind: "assistant"; readonly text: string; readonly model?: string }
  | { readonly kind: "rate-limit"; readonly status: string; readonly resetsAt?: number }
  | { readonly kind: "result"; readonly isError: boolean; readonly subtype: string; readonly text?: string; readonly errors: readonly string[]; readonly usage?: ModelUsage };

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

function usageOf(raw: unknown): ModelUsage | undefined {
  const u = record(raw);
  if (u === undefined) return undefined;
  const output = num(u["output_tokens"]);
  const read = num(u["cache_read_input_tokens"]) ?? 0;
  const write = num(u["cache_creation_input_tokens"]) ?? 0;
  const input = (num(u["input_tokens"]) ?? 0) + read + write;
  return { inputTokens: input, ...(output === undefined ? {} : { outputTokens: output, totalTokens: input + output }) };
}

/** Parses one line of `claude -p --output-format stream-json`. Anything it does not know is skipped. */
export function parseClaudeStreamLine(line: string): ClaudeStreamEvent | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  let data: Record<string, unknown> | undefined;
  try {
    data = record(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
  if (data === undefined) return undefined;
  const type = str(data["type"]);
  if (type === "system") {
    const sessionId = str(data["session_id"]);
    const model = str(data["model"]);
    return sessionId === undefined ? undefined : { kind: "session", sessionId, ...(model === undefined ? {} : { model }) };
  }
  if (type === "assistant") {
    const message = record(data["message"]);
    const content = message?.["content"];
    if (!Array.isArray(content)) return undefined;
    const text = content
      .map((block) => record(block))
      .filter((block) => block?.["type"] === "text")
      .map((block) => str(block?.["text"]) ?? "")
      .join("");
    const model = str(message?.["model"]);
    return text === "" ? undefined : { kind: "assistant", text, ...(model === undefined ? {} : { model }) };
  }
  if (type === "rate_limit_event") {
    const info = record(data["rate_limit_info"]);
    const status = str(info?.["status"]);
    const resetsAt = num(info?.["resetsAt"]);
    return status === undefined ? undefined : { kind: "rate-limit", status, ...(resetsAt === undefined ? {} : { resetsAt }) };
  }
  if (type === "result") {
    const subtype = str(data["subtype"]) ?? "unknown";
    const text = str(data["result"]);
    const errors = Array.isArray(data["errors"]) ? data["errors"].filter((item): item is string => typeof item === "string") : [];
    const usage = usageOf(data["usage"]);
    return {
      kind: "result",
      isError: data["is_error"] === true || subtype.startsWith("error"),
      subtype,
      errors,
      ...(text === undefined ? {} : { text }),
      ...(usage === undefined ? {} : { usage }),
    };
  }
  return undefined;
}

// ---- Omega's tools as a text protocol ----

const TOOL_CALL_OPEN = "<tool_call>";
const TOOL_CALL_CLOSE = "</tool_call>";

function toolSection(tools: readonly ModelToolSchema[]): string {
  if (tools.length === 0) return "";
  return [
    "",
    "Tools: you have no built-in tools here. You can call one of the tools below by ending your reply with exactly one line:",
    '<tool_call>{"name": "<tool name>", "arguments": {...}}</tool_call>',
    "The text before that line is your message. Call a tool only when your instructions ask for it.",
    ...tools.map((tool) => `- ${tool.name}: ${tool.description} Arguments, as JSON Schema: ${JSON.stringify(tool.inputSchema)}`),
  ].join("\n");
}

/** Splits a reply into its message and the tool calls it asked for. A call to a tool not offered is left in the text. */
export function extractToolCalls(text: string, offered: readonly ModelToolSchema[]): { readonly content: string; readonly toolCalls: ToolCall[] } {
  const names = new Set(offered.map(({ name }) => name));
  const toolCalls: ToolCall[] = [];
  const content = replaceBlocks(text, TOOL_CALL_OPEN, TOOL_CALL_CLOSE, (whole, body) => {
    try {
      const call = record(JSON.parse(body));
      const name = str(call?.["name"]);
      const args = record(call?.["arguments"]) ?? {};
      if (name === undefined || !names.has(name)) return whole;
      toolCalls.push({ id: `claude-code-call-${String(toolCalls.length + 1)}`, name, arguments: args as ToolCall["arguments"] });
      return "";
    } catch {
      return whole;
    }
  });
  return { content: content.trim(), toolCalls };
}

const textOf = (content: string | readonly ContentPart[]): string =>
  typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n");

/** The system prompt and the stdin prompt for one call. Earlier tool calls are shown in the same text protocol. */
export function buildClaudePrompt(request: Pick<ModelRequest, "messages" | "tools">): { readonly system: string; readonly prompt: string } {
  const system = request.messages
    .filter(({ role }) => role === "system")
    .map(({ content }) => textOf(content).trim())
    .filter(Boolean)
    .join("\n\n");
  const rest = request.messages.filter(({ role }) => role !== "system");
  const show = (message: Message): string => {
    const calls = (message.toolCalls ?? []).map((call) => `<tool_call>${JSON.stringify({ name: call.name, arguments: call.arguments })}</tool_call>`);
    return [textOf(message.content).trim(), ...calls].filter(Boolean).join("\n");
  };
  const prompt =
    rest.length === 1 && rest[0]?.role === "user"
      ? show(rest[0])
      : rest
          .map((message) => {
            const body = show(message);
            const label = message.role === "user" ? "User" : message.role === "assistant" ? "Assistant" : `Tool result (${message.name ?? "tool"})`;
            return body === "" ? "" : `${label}:\n${body}`;
          })
          .filter(Boolean)
          .join("\n\n");
  return { system: system + toolSection(request.tools), prompt };
}

// ---- The provider ----

export type Track = <T>(work: (env: Readonly<Record<string, string>>) => Promise<T>) => Promise<T>;
export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface ClaudeCodeProviderOptions {
  /** A Claude Code model name, such as `claude-opus-5-5`. */
  readonly model: string;
  readonly claudePath: string;
  /** The host environment the child's short list is picked from. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Runs each `claude` child under the process registry. Without it, the child is only stopped by its timeout. */
  readonly track?: Track;
  readonly timeoutMs?: number;
  readonly spawnImpl?: SpawnFn;
  readonly now?: () => Date;
}

export interface ClaudeCodeProvider extends ModelProvider {
  /** Set when a call stopped at a plan usage limit. Omega may wrap the thrown error, so callers look here. */
  readonly lastPause: UsageLimitPause | undefined;
  /** The model Claude Code reported for the last call. */
  readonly lastModel: string | undefined;
}

export class ClaudeCodeError extends Error {
  override readonly name = "ClaudeCodeError";
}

export function createClaudeCodeProvider(options: ClaudeCodeProviderOptions): ClaudeCodeProvider {
  const model = options.model.trim();
  if (!MODEL_RE.test(model)) throw new ClaudeCodeError("A Claude Code model name must start with a letter or digit and hold no spaces");
  const spawnFn: SpawnFn = options.spawnImpl ?? ((command, args, spawnOptions) => spawn(command, [...args], spawnOptions));
  const track: Track = options.track ?? ((work) => work({}));
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  let lastPause: UsageLimitPause | undefined;
  let lastModel: string | undefined;

  async function generate(request: ModelRequest): Promise<ModelResponse> {
    const { system, prompt } = buildClaudePrompt(request);
    const args = [
      "-p",
      ...["--output-format", "stream-json", "--verbose"],
      ...["--permission-mode", "dontAsk", "--tools", ""],
      ...["--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--setting-sources", ""],
      "--no-session-persistence",
      ...["--model", model],
      ...(system === "" ? [] : [`--append-system-prompt=${system}`]),
    ];
    // An empty folder, so no project file or CLAUDE.md of any repository reaches the agent.
    const cwd = mkdtempSync(join(tmpdir(), "kk-claude-"));
    try {
      const events = await track((extraEnv) => runClaude(spawnFn, options.claudePath, args, prompt, { cwd, env: claudeChildEnv(options.env, extraEnv), timeoutMs, ...(request.signal ? { signal: request.signal } : {}) }));
      const session = events.find((event) => event.kind === "session");
      const result = events.findLast((event) => event.kind === "result");
      const assistant = events.flatMap((event) => (event.kind === "assistant" ? [event] : []));
      lastModel = assistant.at(-1)?.model ?? (session?.kind === "session" ? session.model : undefined);
      if (result?.kind !== "result" || result.isError) {
        const limit = events.findLast((event) => event.kind === "rate-limit");
        const detail = result?.kind === "result" ? [...result.errors, result.text ?? ""].join(" ").trim() : "";
        const rejected = limit?.kind === "rate-limit" && limit.status !== "allowed" && limit.status !== "allowed_warning";
        // Claude Code's own rate-limit event, when it says rejected, is the plainest sign; its text is the fallback.
        const pause = rejected ? usageLimitFromText(`usage limit reached ${detail}`, options.now?.(), limit.resetsAt) : usageLimitFromText(detail, options.now?.());
        if (pause !== undefined) {
          lastPause = pause;
          throw pause;
        }
        throw new ClaudeCodeError(result === undefined ? "Claude Code ended without a result" : `Claude Code failed (${result.subtype}): ${detail.slice(0, 400)}`);
      }
      const text = result.text ?? assistant.map((event) => event.text).join("\n\n");
      const { content, toolCalls } = extractToolCalls(text, request.tools);
      return {
        content,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        ...(result.usage === undefined ? {} : { usage: result.usage }),
        metadata: { claudeCodeModel: lastModel ?? model },
      };
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  return {
    id: `${CLAUDE_CODE_PROVIDER}:${model}`,
    supports: ["text"],
    requestModel: model,
    generate,
    get lastPause() {
      return lastPause;
    },
    get lastModel() {
      return lastModel;
    },
  };
}

interface RunOptions {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

function runClaude(spawnFn: SpawnFn, claudePath: string, args: readonly string[], prompt: string, options: RunOptions): Promise<ClaudeStreamEvent[]> {
  return new Promise((resolve, reject) => {
    const child = spawnFn(claudePath, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });
    const events: ClaudeStreamEvent[] = [];
    let buffer = "";
    let stderr = "";
    let stopped: string | undefined;
    const stop = (why: string): void => {
      stopped ??= why;
      child.kill("SIGTERM");
      setTimeout(() => child.exitCode === null && child.kill("SIGKILL"), 2_000).unref();
    };
    const timer = setTimeout(() => {
      stop(`Claude Code took longer than ${String(options.timeoutMs)} ms`);
    }, options.timeoutMs);
    const onAbort = (): void => {
      stop("the model call was cancelled");
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const take = (line: string): void => {
      const event = parseClaudeStreamLine(line);
      if (event !== undefined) events.push(event);
    };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        take(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-2_000);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(new ClaudeCodeError(`Could not start Claude Code: ${error.message}`));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      take(buffer);
      if (stopped !== undefined) reject(new ClaudeCodeError(stopped));
      else if (code !== 0 && !events.some((event) => event.kind === "result")) {
        reject(new ClaudeCodeError(`Claude Code exited ${String(code)}: ${stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300)}`));
      } else resolve(events);
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(prompt);
  });
}
