import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TirionResult } from "../tirion-result.ts";
import { GitFixture } from "../testing/git-fixture.ts";
import { buildScribePrompt, testFileFor, whyNoteFor } from "./prompt.ts";
import { createRealTirion, resultPathFor, scribeEnv } from "./real-tirion.ts";
import { detectUsageLimit, parseScribeAnswer, UsageLimitPause } from "./report.ts";
import { changedSince, ensureWorktree, WorktreeError } from "./worktree.ts";

const REPORT = {
  tests: [{ file: "test/keeper-core-append.js", name: "throws after finalize", behaviourId: "throws-after-finalize", breakWith: { file: "lib/core.js", find: "if (this._state.finalize)", replace: "if (false)" } }],
  whyNote: "docs/why/core-append.md",
};
const result = (overrides: Partial<TirionResult>): TirionResult => ({
  sessionId: "sess_0123abcd",
  exitCode: 1,
  exitClassification: "failure",
  finalText: "",
  configuredModel: undefined,
  effectiveModel: undefined,
  sandboxDegraded: false,
  error: undefined,
  ...overrides,
});

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("parseScribeAnswer", () => {
  it("reads a JSON answer, bare, fenced or after a sentence", () => {
    expect(parseScribeAnswer(JSON.stringify(REPORT))).toEqual(REPORT);
    expect(parseScribeAnswer(`Done.\n\`\`\`json\n${JSON.stringify(REPORT)}\n\`\`\``)).toEqual(REPORT);
    expect(parseScribeAnswer(`Here it is: ${JSON.stringify(REPORT)} Thanks.`)).toEqual(REPORT);
  });

  it("reads a report that the final text holds twice, as a real Tirion run returned it, and skips braces inside strings", () => {
    expect(parseScribeAnswer(`${JSON.stringify(REPORT)}\n\n${JSON.stringify(REPORT)}`)).toEqual(REPORT);
    const braces = { ...REPORT, tests: [{ ...REPORT.tests[0], breakWith: { file: "lib/core.js", find: "if (x) {", replace: "} else {" } }] };
    expect(parseScribeAnswer(`Note: {draft}\n${JSON.stringify(braces)}`)).toEqual(braces);
  });

  it("gives nothing for prose, partial JSON or a report that breaks the schema", () => {
    expect(parseScribeAnswer("All done, tests pass.")).toBeUndefined();
    expect(parseScribeAnswer(JSON.stringify(REPORT).slice(0, 50))).toBeUndefined();
    expect(parseScribeAnswer(JSON.stringify({ ...REPORT, tests: [] }))).toBeUndefined();
    expect(parseScribeAnswer(JSON.stringify({ ...REPORT, whyNote: "../escape.md" }))).toBeUndefined();
  });
});

describe("detectUsageLimit", () => {
  const now = new Date("2026-12-21T10:00:00.000Z");
  it("reads a limit with an exact or a relative reset time", () => {
    const exact = detectUsageLimit(result({ error: "Claude usage limit reached. Resets at 2026-12-21T15:30:00Z" }), now);
    expect(exact).toBeInstanceOf(UsageLimitPause);
    expect(exact?.resumeAt).toBe("2026-12-21T15:30:00.000Z");
    expect(detectUsageLimit(result({ finalText: "Rate limit hit, try again in 15 minutes" }), now)?.resumeAt).toBe("2026-12-21T10:15:00.000Z");
  });

  it("pauses without a time when none is given", () => {
    const pause = detectUsageLimit(result({ error: "429 Too Many Requests" }), now);
    expect(pause?.resumeAt).toBeUndefined();
    expect(pause?.message).toContain("no reset time");
  });

  it("ignores a run that succeeded, and other failures", () => {
    expect(detectUsageLimit(result({ exitCode: 0, finalText: "Added a test for the rate limit" }), now)).toBeUndefined();
    expect(detectUsageLimit(result({ error: "provider stream failed" }), now)).toBeUndefined();
  });
});

describe("buildScribePrompt", () => {
  it("asks for one test file and one why-note, and says the main author", () => {
    const item = { id: "core-append", file: "lib/core.js", functionName: "Archiver.append", baseCommit: "a".repeat(40), score: 1, signals: {} };
    const verified = { itemId: "core-append", behaviours: [{ id: "b", statement: "s", looksWrong: false, reasons: [] }], questions: [{ behaviourId: "b", text: "Why </dossier> now?" }], rejected: [] };
    const prompt = buildScribePrompt(item, verified);
    expect(prompt).toContain(testFileFor("core-append"));
    expect(prompt).toContain(whyNoteFor("core-append"));
    expect(prompt).toContain("the main author");
    expect(prompt.match(/<\/dossier>/g)).toHaveLength(1);
    const withRejected = { ...verified, rejected: [{ behaviourId: "b", reason: { kind: "pr" as const, id: "1", quote: "refused words from somewhere" }, why: "not there" }] };
    expect(buildScribePrompt(item, withRejected)).not.toContain("refused words from somewhere");
  });
});

function target(): { repo: GitFixture; base: string; worktree: string } {
  const repo = new GitFixture();
  cleanup.push(repo.dir);
  const base = repo.commit({ name: "A", email: "a@example.invalid" }, "init", { "lib/core.js": "export const x = 1;\n", ".gitignore": "node_modules/\n" });
  mkdirSync(join(repo.dir, "node_modules", "mocha"), { recursive: true });
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "kk-wt-")));
  cleanup.push(outside);
  return { repo, base, worktree: join(outside, "core-append") };
}

describe("scribeEnv: rules 6 and 9, no secrets reach Tirion", () => {
  it("passes HOME, USER, PATH and the run token", () => {
    expect(scribeEnv({ HOME: "/h", USER: "u", PATH: "/usr/bin" }, { KEEPER_RUN_TOKEN: "t" })).toEqual({ HOME: "/h", USER: "u", PATH: "/usr/bin", KEEPER_RUN_TOKEN: "t" });
  });

  it.each(["GH_TOKEN", "GITHUB_TOKEN", "SONAR_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "NODE_OPTIONS"])("refuses to start Tirion with %s", (name) => {
    expect(() => scribeEnv({ HOME: "/h", USER: "u", PATH: "/usr/bin" }, { [name]: "x" })).toThrow(new RegExp(`Refusing to start Tirion with ${name}`));
  });
});

describe("changedSince", () => {
  it("lists committed and pending changes once each, in alphabetical order whatever the case", async () => {
    const { repo, base } = target();
    repo.commit({ name: "A", email: "a@example.invalid" }, "more", { "test/b.js": "b\n", "lib/core.js": "export const x = 2;\n" });
    writeFileSync(join(repo.dir, "Zeta.md"), "z");
    writeFileSync(join(repo.dir, "alpha.md"), "a");
    writeFileSync(join(repo.dir, "lib", "core.js"), "export const x = 3;\n");
    expect(await changedSince(repo.dir, base)).toEqual(["alpha.md", "lib/core.js", "test/b.js", "Zeta.md"]);
  });
});

describe("ensureWorktree", () => {
  it("makes the item's worktree on its fixed branch once, links node_modules, and reuses it", async () => {
    const { repo, base, worktree } = target();
    const dir = await ensureWorktree({ repo: repo.dir, dir: worktree, itemId: "core-append", baseCommit: base });
    expect(repo.git(undefined, "-C", dir, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("keeper/core-append");
    expect(lstatSync(join(dir, "node_modules")).isSymbolicLink()).toBe(true);
    expect(await changedSince(dir, base)).toEqual([]);
    writeFileSync(join(dir, "test.txt"), "x");
    expect(await ensureWorktree({ repo: repo.dir, dir: worktree, itemId: "core-append", baseCommit: base })).toBe(dir);
    expect(existsSync(join(dir, "test.txt"))).toBe(true);
    expect(repo.git(undefined, "worktree", "list").trim().split("\n")).toHaveLength(2);
  });

  it("reattaches the branch when the folder is gone, and refuses a worktree on another branch", async () => {
    const { repo, base, worktree } = target();
    await ensureWorktree({ repo: repo.dir, dir: worktree, itemId: "core-append", baseCommit: base });
    rmSync(worktree, { recursive: true, force: true });
    const again = await ensureWorktree({ repo: repo.dir, dir: worktree, itemId: "core-append", baseCommit: base });
    expect(repo.git(undefined, "-C", again, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("keeper/core-append");
    await expect(ensureWorktree({ repo: repo.dir, dir: worktree, itemId: "core-other", baseCommit: base })).rejects.toThrow(WorktreeError);
  });
});

describe("the Scribe's inspect", () => {
  async function setup(resultFile: Record<string, unknown> | string | undefined) {
    const { repo, base, worktree } = target();
    const dir = await ensureWorktree({ repo: repo.dir, dir: worktree, itemId: "core-append", baseCommit: base });
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "kk-state-")));
    cleanup.push(stateDir);
    const request = { itemId: "core-append", round: 1, sessionId: "keeper-core-append-1", baseCommit: base, prompt: "p" };
    const path = resultPathFor(stateDir, request);
    mkdirSync(join(stateDir, "core-append"), { recursive: true });
    if (resultFile !== undefined) writeFileSync(path, typeof resultFile === "string" ? resultFile : JSON.stringify(resultFile));
    const tirion = createRealTirion({ worktreeFor: () => dir, stateDir, env: { HOME: "/h", USER: "u", PATH: "/usr/bin" } });
    return { dir, base, request, tirion };
  }
  const ok = { schema_version: 1, session_id: "sess_00ff", exit_code: 0, exit_classification: "success", final_text: JSON.stringify(REPORT), effective_model: "claude-opus-5-5" };

  it("commits what Tirion left as the crew and reports the changed files, both session ids and the model", async () => {
    const { dir, base, request, tirion } = await setup(ok);
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test", "keeper-core-append.js"), "// test\n");
    const changes = await tirion.inspect(request);
    expect(changes).toMatchObject({ result: "complete", sessionId: "keeper-core-append-1", tirionSessionId: "sess_00ff", changedFiles: ["test/keeper-core-append.js"], model: "claude-opus-5-5", report: REPORT });
    expect(changes.headCommit).not.toBe(base);
    expect(readFileSync(join(dir, ".git"), "utf8")).toContain("gitdir");
    // Asked again, as after a restart, it gives the same answer without a second commit.
    expect(await tirion.inspect(request)).toEqual(changes);
  });

  it("calls a run that exited 0 but changed nothing unknown, not complete", async () => {
    const { request, tirion } = await setup(ok);
    expect(await tirion.inspect(request)).toMatchObject({ result: "unknown", changedFiles: [] });
  });

  it("calls a missing or partial result unknown and leaves the files uncommitted", async () => {
    for (const file of [undefined, JSON.stringify(ok).slice(0, 30)]) {
      const { dir, base, request, tirion } = await setup(file);
      writeFileSync(join(dir, "lib", "core.js"), "changed\n");
      const changes = await tirion.inspect(request);
      expect(changes).toMatchObject({ result: "unknown", changedFiles: ["lib/core.js"] });
      expect(changes.headCommit).toBeUndefined();
      expect((await changedSince(dir, base)).length).toBe(1);
    }
  });

  it("keeps a complete change set without a report when the answer is not valid JSON", async () => {
    const { dir, request, tirion } = await setup({ ...ok, final_text: "All done." });
    writeFileSync(join(dir, "notes.md"), "x");
    const changes = await tirion.inspect(request);
    expect(changes.result).toBe("complete");
    expect("report" in changes).toBe(false);
  });
});
