import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runChecked, runCommand, type RunCommand } from "./command.ts";
import { assertForkOnly, assertPullInFork, ForkGuardError, guardTargetClone, repoOfUrl } from "./target-guard.ts";

const FORK = "Fahad-Dezloper/node-archiver";
const remotes = (...urls: string[]): string => urls.map((url, index) => `r${String(index)}\t${url} (fetch)\nr${String(index)}\t${url} (push)`).join("\n");

describe("assertForkOnly", () => {
  it.each([
    "https://github.com/Fahad-Dezloper/node-archiver.git",
    "https://github.com/Fahad-Dezloper/node-archiver",
    "git@github.com:Fahad-Dezloper/node-archiver.git",
    "ssh://git@github.com/fahad-dezloper/node-archiver",
  ])("accepts the fork as %s", (url) => {
    expect(() => {
      assertForkOnly(remotes(url), FORK);
    }).not.toThrow();
  });

  it.each<[string, string]>([
    ["the upstream over https", remotes("https://github.com/archiverjs/node-archiver.git")],
    ["the upstream over ssh", remotes("git@github.com:archiverjs/node-archiver.git")],
    ["the upstream as a second remote", remotes("https://github.com/Fahad-Dezloper/node-archiver.git", "https://github.com/archiverjs/node-archiver")],
    ["the upstream as a push URL only", "origin\thttps://github.com/Fahad-Dezloper/node-archiver.git (fetch)\norigin\thttps://github.com/archiverjs/node-archiver.git (push)"],
    ["another repository", remotes("https://github.com/someone/node-archiver.git")],
    ["another host", remotes("https://gitlab.com/Fahad-Dezloper/node-archiver.git")],
    ["a local path", remotes("/tmp/node-archiver")],
    ["no remote at all", ""],
  ])("refuses %s", (_why, output) => {
    expect(() => {
      assertForkOnly(output, FORK);
    }).toThrow(ForkGuardError);
  });

  it("names the upstream when it finds it", () => {
    expect(() => {
      assertForkOnly(remotes("https://github.com/archiverjs/node-archiver.git"), FORK);
    }).toThrow(/upstream archiverjs\/node-archiver/);
    expect(repoOfUrl("https://x@github.com/a/b.git")).toBe("a/b");
  });
});

describe("assertPullInFork", () => {
  const pull = (base: string | null, head: string | null, ref = "master") => ({
    base: { ref, repo: base === null ? null : { full_name: base } },
    head: { repo: head === null ? null : { full_name: head } },
  });

  it("accepts a pull request from the fork into its base branch", () => {
    expect(() => {
      assertPullInFork(pull(FORK, FORK), FORK, "master");
    }).not.toThrow();
  });

  it.each([
    ["a base in the upstream", pull("archiverjs/node-archiver", FORK)],
    ["a head from elsewhere", pull(FORK, "someone/node-archiver")],
    ["a deleted head repository", pull(FORK, null)],
    ["another base branch", pull(FORK, FORK, "main")],
  ])("refuses %s", (_why, value) => {
    expect(() => {
      assertPullInFork(value, FORK, "master");
    }).toThrow(ForkGuardError);
  });
});

describe("guardTargetClone", () => {
  const fake = (remoteOutput: string, insteadOf: { code: number; stdout: string }): RunCommand =>
    (_program, args) => Promise.resolve(args[0] === "remote" ? { code: 0, signal: null, stdout: remoteOutput, stderr: "" } : { ...insteadOf, signal: null, stderr: "" });

  it("passes a clone whose only remote is the fork and which rewrites no URL", async () => {
    await expect(guardTargetClone("/t", FORK, fake(remotes("https://github.com/Fahad-Dezloper/node-archiver.git"), { code: 1, stdout: "" }))).resolves.toBeUndefined();
  });

  it("refuses an insteadOf rule, and an upstream remote", async () => {
    await expect(guardTargetClone("/t", FORK, fake(remotes("https://github.com/Fahad-Dezloper/node-archiver.git"), { code: 0, stdout: "url.https://github.com/archiverjs/.insteadof https://github.com/Fahad-Dezloper/\n" }))).rejects.toThrow(/insteadOf/);
    await expect(guardTargetClone("/t", FORK, fake(remotes("https://github.com/archiverjs/node-archiver.git"), { code: 1, stdout: "" }))).rejects.toThrow(ForkGuardError);
  });

  it("refuses the real target clone if it ever gains the upstream as a remote", async () => {
    // Real git on a throwaway repository.
    const dir = mkdtempSync(join(tmpdir(), "kk-guard-"));
    try {
      await runChecked(runCommand, "git", ["init", "-q", dir]);
      await runChecked(runCommand, "git", ["remote", "add", "origin", "https://github.com/Fahad-Dezloper/node-archiver.git"], { cwd: dir });
      await expect(guardTargetClone(dir, FORK)).resolves.toBeUndefined();
      await runChecked(runCommand, "git", ["remote", "add", "upstream", "https://github.com/archiverjs/node-archiver.git"], { cwd: dir });
      await expect(guardTargetClone(dir, FORK)).rejects.toThrow(/upstream/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
