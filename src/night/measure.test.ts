import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { runCommand, type RunCommand } from "../command.ts";
import { GitFixture } from "../testing/git-fixture.ts";
import { fetchBaseHead, measureTests, parseMochaStats } from "./measure.ts";

const AUTHOR = { name: "A", email: "a@example.invalid" };
const fixtures: string[] = [];
afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const fixture = (): GitFixture => {
  const repo = new GitFixture();
  fixtures.push(repo.dir);
  return repo;
};
const scratchFolders = (): string[] => readdirSync(tmpdir()).filter((name) => name.startsWith("kk-measure-"));

describe("parseMochaStats", () => {
  it("reads mocha's stats after any noise, and nothing from a broken or partial report", () => {
    expect(parseMochaStats('warning {not json}\n{"stats":{"passes":3,"failures":1,"pending":2},"tests":[]}')).toEqual({ passes: 3, failures: 1, pending: 2 });
    expect(parseMochaStats('{"stats":{"passes":3}}')).toBeUndefined();
    expect(parseMochaStats("no report")).toBeUndefined();
  });
});

describe("measureTests", () => {
  it("runs mocha in a scratch worktree at the commit, and removes the worktree afterwards", async () => {
    const repo = fixture();
    const commit = repo.commit(AUTHOR, "init", { "lib/a.js": "1\n", ".gitignore": "node_modules/\n" });
    mkdirSync(`${repo.dir}/node_modules/mocha/bin`, { recursive: true });
    const before = scratchFolders();
    const seen: { cwd: string | undefined; hasModules: boolean }[] = [];
    const run: RunCommand = async (program, args, options) => {
      if (program === "git") return runCommand(program, args, options);
      seen.push({ cwd: options?.cwd, hasModules: existsSync(`${options?.cwd ?? ""}/node_modules`) });
      return { code: 0, signal: null, stdout: '{"stats":{"passes":7,"failures":0,"pending":1}}', stderr: "" };
    };
    expect(await measureTests(repo.dir, commit, run)).toEqual({ passes: 7, failures: 0, pending: 1 });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.hasModules).toBe(true);
    expect(repo.git(undefined, "worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(scratchFolders()).toEqual(before);
  });

  it("gives no number when mocha prints no report, or when the clone has no node_modules", async () => {
    const repo = fixture();
    const commit = repo.commit(AUTHOR, "init", { "lib/a.js": "1\n", ".gitignore": "node_modules/\n" });
    const silent: RunCommand = (program, args, options) => (program === "git" ? runCommand(program, args, options) : Promise.resolve({ code: 1, signal: null, stdout: "crashed", stderr: "" }));
    await expect(measureTests(repo.dir, commit, silent)).rejects.toThrow(/no node_modules/);
    mkdirSync(`${repo.dir}/node_modules`);
    await expect(measureTests(repo.dir, commit, silent)).rejects.toThrow(/no JSON report \(exit 1\)/);
    expect(repo.git(undefined, "worktree", "list").trim().split("\n")).toHaveLength(1);
  });
});

describe("fetchBaseHead", () => {
  it("returns the base branch's head as the remote has it now", async () => {
    const origin = fixture();
    origin.commit(AUTHOR, "one", { "a.txt": "1" });
    const clone = fixture();
    clone.git(undefined, "remote", "add", "origin", origin.dir);
    const head = origin.commit(AUTHOR, "two", { "a.txt": "2" });
    expect(await fetchBaseHead(clone.dir, "main", runCommand)).toBe(head);
  });
});
