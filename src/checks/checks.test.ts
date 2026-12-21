import { existsSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCommand, type CommandResult, type RunCommand } from "../command.ts";
import type { CompleteChangeSet, ScribeTest } from "../schemas.ts";
import { GitFixture } from "../testing/git-fixture.ts";
import { checkAllowedPaths } from "./allowed-paths.ts";
import { runChecks } from "./run-checks.ts";
import { applyBreak, canFail, parseMochaReport, stableRuns } from "./target-tests.ts";

const AUTHOR = { name: "A", email: "a@example.invalid" };
const SOURCE = "export function append(state) {\n  if (state.finalized) throw new Error('QUEUECLOSED');\n}\n";
const TEST: ScribeTest = {
  file: "test/keeper-core-append.js",
  name: "throws QUEUECLOSED after finalize",
  behaviourId: "throws-after-finalize",
  breakWith: { file: "lib/core.js", find: "if (state.finalized)", replace: "if (false)" },
};

const done = (code: number, stdout = ""): CommandResult => ({ code, signal: null, stdout, stderr: "" });
const report = (passes: string[], failures: string[]): string =>
  `noise from a test\n${JSON.stringify({ stats: {}, passes: passes.map((fullTitle) => ({ fullTitle })), failures: failures.map((fullTitle) => ({ fullTitle })) }, null, 2)}`;

interface FakeOptions {
  /** Exit codes of `npm test`, in order. */
  readonly npm?: number[];
  /** Simulates a test that writes into the worktree. */
  readonly dirtyOnRun?: boolean;
}

/** Real git; `npm test` and mocha are simulated from the files on disk: the test fails only if `lib/core.js` lost its check. */
function fakeRun({ npm = [0, 0, 0], dirtyOnRun = false }: FakeOptions = {}) {
  const calls: string[] = [];
  const run: RunCommand = async (program, args, options) => {
    if (program === "git") return runCommand(program, args, options);
    const cwd = options?.cwd ?? "";
    calls.push(`${program} ${args.at(-1) ?? ""}`);
    if (program === "npm") {
      if (dirtyOnRun) await runCommand("sh", ["-c", "echo x > stray.txt"], { cwd });
      return done(npm.shift() ?? 0);
    }
    const file = args.at(-1) ?? "";
    if (!existsSync(join(cwd, file))) return done(1, "");
    const intact = readFileSync(join(cwd, "lib", "core.js"), "utf8").includes("if (state.finalized)");
    const title = `append ${TEST.name}`;
    return intact ? done(0, report([title], [])) : done(1, report([], [title]));
  };
  return { run, calls };
}

const fixtures: string[] = [];
afterEach(() => {
  for (const dir of fixtures.splice(0)) runCommand("rm", ["-rf", dir]).catch(() => undefined);
});

function scribed(files: Record<string, string> = {}): { dir: string; base: string; head: string } {
  const repo = new GitFixture();
  fixtures.push(repo.dir);
  const base = repo.commit(AUTHOR, "init", { "lib/core.js": SOURCE, ".gitignore": "node_modules/\n" });
  const head = repo.commit(AUTHOR, "scribe", { [TEST.file]: "// test\n", "docs/why/core-append.md": "# why\n", ...files });
  return { dir: repo.dir, base, head };
}
const deps = (run: RunCommand) => ({ run, env: { PATH: process.env["PATH"] ?? "" }, scratchRoot: tmpdir() });

describe("checkAllowedPaths", () => {
  it("accepts tests plus one why-note", () => {
    expect(checkAllowedPaths(["test/keeper-a.js", "test/helpers/x.js", "docs/why/a.md"])).toBeUndefined();
  });
  it.each([
    [["lib/core.js", "test/a.js", "docs/why/a.md"], /outside test\/ and docs\/why\/: lib\/core.js/],
    [["test/a.js", "docs/why/a.md", "package.json"], /package.json/],
    [["docs/why/a.md"], /no test file/],
    [["test/a.js"], /exactly one why-note/],
    [["test/a.js", "docs/why/a.md", "docs/why/b.md"], /exactly one why-note under docs\/why\/, found 2/],
    [["test/a.js", "docs/why/a.md", "docs/why/img/x.png"], /may hold only the why-note/],
    [["test/a.js", "docs/why/a.md", "docs/whys.md"], /outside/],
  ])("refuses %j", (changed, message) => {
    expect(checkAllowedPaths(changed)).toMatch(message);
  });
});

describe("stableRuns", () => {
  it("needs three passing runs on unchanged source", async () => {
    const { dir, base } = scribed();
    const { run, calls } = fakeRun();
    expect(await stableRuns(dir, base, deps(run))).toEqual({ passingRuns: 3 });
    expect(calls.filter((call) => call.startsWith("npm"))).toHaveLength(3);
  });

  it("stops at a flaky run and says which", async () => {
    const { dir, base } = scribed();
    const flaky = await stableRuns(dir, base, deps(fakeRun({ npm: [0, 1, 0] }).run));
    expect(flaky.passingRuns).toBe(1);
    expect(flaky.failure).toMatch(/^run 2 failed/);
  });

  it("refuses changed source, uncommitted files, and a run that writes files", async () => {
    const changed = scribed({ "lib/core.js": "changed" });
    expect((await stableRuns(changed.dir, changed.base, deps(fakeRun().run))).failure).toMatch(/source changed since .*lib\/core.js/);
    const dirty = scribed();
    await runCommand("sh", ["-c", "echo y > loose.txt"], { cwd: dirty.dir });
    expect((await stableRuns(dirty.dir, dirty.base, deps(fakeRun().run))).failure).toMatch(/uncommitted changes/);
    const writes = scribed();
    const written = await stableRuns(writes.dir, writes.base, deps(fakeRun({ dirtyOnRun: true }).run));
    expect(written.passingRuns).toBe(0);
    expect(written.failure).toMatch(/run 1 changed the files/);
  });
});

describe("canFail", () => {
  it("confirms a test fails when its behaviour is broken, in a scratch copy, and leaves the worktree alone", async () => {
    const { dir } = scribed();
    expect(await canFail(dir, [TEST], deps(fakeRun().run))).toEqual([{ name: TEST.name, failed: true }]);
    expect(readFileSync(join(dir, "lib", "core.js"), "utf8")).toBe(SOURCE);
  });

  it("refuses a break that does not touch the behaviour, or that targets tests or docs", async () => {
    const { dir } = scribed();
    const results = await canFail(
      dir,
      [
        { ...TEST, breakWith: { file: "lib/core.js", find: "QUEUECLOSED", replace: "OTHER" } },
        { ...TEST, breakWith: { file: TEST.file, find: "test", replace: "x" } },
        { ...TEST, breakWith: { file: "docs/why/core-append.md", find: "why", replace: "x" } },
        { ...TEST, breakWith: { file: "lib/core.js", find: "not in the file", replace: "x" } },
        { ...TEST, breakWith: { file: "lib/missing.js", find: "x", replace: "y" } },
        { ...TEST, name: "a test that does not exist" },
      ],
      deps(fakeRun().run),
    );
    expect(results.map(({ failed, reason }) => [failed, reason])).toEqual([
      [false, `"${TEST.name}" still passed with the behaviour broken`],
      [false, `the break must change the source, not ${TEST.file}`],
      [false, "the break must change the source, not docs/why/core-append.md"],
      [false, "the text to break was not found"],
      [false, "lib/missing.js does not exist"],
      [false, `no passing test named "a test that does not exist" in ${TEST.file}`],
    ]);
  });

  it("refuses a break or a test whose path leads out of the worktree through a symlink", async () => {
    const { dir } = scribed();
    const outside = mkdtempSync(join(tmpdir(), "kk-outside-"));
    fixtures.push(outside);
    writeFileSync(join(outside, "victim.js"), SOURCE);
    symlinkSync(join(outside, "victim.js"), join(dir, "lib", "evil.js"));
    symlinkSync(outside, join(dir, "test", "out"));
    const results = await canFail(
      dir,
      [
        { ...TEST, breakWith: { ...TEST.breakWith, file: "lib/evil.js" } },
        { ...TEST, file: "test/out/victim.js" },
      ],
      deps(fakeRun().run),
    );
    expect(results.map(({ failed, reason }) => [failed, reason])).toEqual([
      [false, "lib/evil.js leads outside " + realpathSync(dir) + " through a symlink"],
      [false, "test/out/victim.js leads outside " + realpathSync(dir) + " through a symlink"],
    ]);
    expect(readFileSync(join(outside, "victim.js"), "utf8")).toBe(SOURCE);
  });

  it("applies a break only where its text appears exactly once", () => {
    expect(applyBreak("a b a", { find: "a", replace: "c" })).toEqual({ refused: "the text to break appears more than once" });
    expect(applyBreak("a b", { find: "a", replace: "a" })).toEqual({ refused: "the break changes nothing" });
    expect(applyBreak("a b", { find: "b", replace: "c" })).toBe("a c");
    expect(parseMochaReport("no json")).toBeUndefined();
    expect(parseMochaReport("{\n \"x\": 1\n}")).toBeUndefined();
  });
});

describe("runChecks", () => {
  const changeSet = (head: string, base: string, overrides: Partial<CompleteChangeSet> = {}): CompleteChangeSet => ({
    itemId: "core-append",
    sessionId: "keeper-core-append-1",
    baseCommit: base,
    result: "complete",
    tirionSessionId: "sess_00",
    headCommit: head,
    changedFiles: [TEST.file, "docs/why/core-append.md"],
    model: "m",
    report: { tests: [TEST], whyNote: "docs/why/core-append.md" },
    ...overrides,
  });

  it("passes when every rule holds", async () => {
    const { dir, base, head } = scribed();
    expect(await runChecks(changeSet(head, base), dir, deps(fakeRun().run))).toMatchObject({ ok: true, checks: { allowedPaths: true, passingRuns: 3, canFail: true } });
  });

  it("parks on the first rule that fails, without running the tests when paths are wrong", async () => {
    const { dir, base, head } = scribed();
    const { run, calls } = fakeRun();
    const reason = async (changes: CompleteChangeSet, runner: RunCommand = run): Promise<string> => {
      const outcome = await runChecks(changes, dir, deps(runner));
      return outcome.ok ? "passed" : outcome.reason;
    };
    expect(await reason(changeSet(head, base, { changedFiles: ["lib/core.js", TEST.file, "docs/why/core-append.md"] }))).toMatch(/^allowed paths/);
    expect(calls).toEqual([]);
    const withoutReport = { ...changeSet(head, base) };
    delete withoutReport.report;
    expect(await reason(withoutReport)).toMatch(/no valid structured result/);
    expect(await reason(changeSet(head, base, { report: { tests: [{ ...TEST, file: "test/other.js" }], whyNote: "docs/why/core-append.md" } }))).toMatch(/did not change: test\/other.js/);
    expect(await reason(changeSet(head, base), fakeRun({ npm: [1] }).run)).toMatch(/^tests on unchanged source/);
    const weak = changeSet(head, base, { report: { tests: [{ ...TEST, breakWith: { file: "lib/core.js", find: "QUEUECLOSED", replace: "X" } }], whyNote: "docs/why/core-append.md" } });
    expect(await reason(weak, fakeRun().run)).toMatch(/^can-fail/);
  });
});
