import { describe, expect, it } from "vitest";
import type { CommandResult, RunCommand } from "./command.ts";
import { assertAllowedGh, assertAllowedGit, forkUrl, GitHubWriter, WriteRefused } from "./gh-writer.ts";

const FORK = "Fahad-Dezloper/node-archiver";
const TARGET = { fork: FORK, baseBranch: "master" };
const URL = forkUrl(FORK);
const SHA = "a".repeat(40);
const R = `repos/${FORK}`;
const api = (method: string, path: string, ...fields: string[]): string[] => ["api", "--hostname", "github.com", "--method", method, path, ...fields];

describe("assertAllowedGit", () => {
  it.each([
    ["push", URL, `${SHA}:refs/heads/keeper/core-append`],
    ["ls-remote", URL, "refs/heads/keeper/core-append"],
  ])("allows %s", (...argv) => {
    expect(() => {
      assertAllowedGit(argv, TARGET);
    }).not.toThrow();
  });

  it.each<[string, string[]]>([
    ["a force push with +", ["push", URL, `+${SHA}:refs/heads/keeper/x`]],
    ["--force", ["push", "--force", URL, `${SHA}:refs/heads/keeper/x`]],
    ["a trailing --force", ["push", URL, `${SHA}:refs/heads/keeper/x`, "--force"]],
    ["--force-with-lease", ["push", "--force-with-lease", URL, `${SHA}:refs/heads/keeper/x`]],
    ["a deletion", ["push", URL, ":refs/heads/keeper/x"]],
    ["--delete", ["push", "--delete", URL, "keeper/x"]],
    ["--mirror", ["push", "--mirror", URL]],
    ["tags", ["push", URL, `${SHA}:refs/tags/v1`]],
    ["the base branch", ["push", URL, `${SHA}:refs/heads/master`]],
    ["a branch name instead of a commit", ["push", URL, "keeper/x:refs/heads/keeper/x"]],
    ["two refs", ["push", URL, `${SHA}:refs/heads/keeper/x`, `${SHA}:refs/heads/keeper/y`]],
    ["the upstream", ["push", "https://github.com/archiverjs/node-archiver.git", `${SHA}:refs/heads/keeper/x`]],
    ["a remote name", ["push", "origin", `${SHA}:refs/heads/keeper/x`]],
    ["another repository", ["push", "https://github.com/someone/node-archiver.git", `${SHA}:refs/heads/keeper/x`]],
    ["another command", ["fetch", URL, "refs/heads/keeper/x"]],
  ])("refuses %s", (_why, argv) => {
    expect(() => {
      assertAllowedGit(argv, TARGET);
    }).toThrow(WriteRefused);
  });
});

describe("assertAllowedGh", () => {
  it.each<[string, string[]]>([
    ["the pull requests of a keeper branch", api("GET", `${R}/pulls?state=all&head=Fahad-Dezloper:keeper/core-append&per_page=100`)],
    ["one pull request", api("GET", `${R}/pulls/12`)],
    ["its files", api("GET", `${R}/pulls/12/files?per_page=100`)],
    ["check runs", api("GET", `${R}/commits/${SHA}/check-runs?per_page=100`)],
    ["the combined status", api("GET", `${R}/commits/${SHA}/status`)],
    ["annotations", api("GET", `${R}/check-runs/123/annotations?per_page=50`)],
    ["one commit", api("GET", `${R}/commits/${SHA}`)],
    ["a compare of two commits", api("GET", `${R}/compare/${SHA}...${SHA}`)],
    ["a compare from the base branch", api("GET", `${R}/compare/master...${SHA}`)],
    ["opening a pull request", api("POST", `${R}/pulls`, "-f", "title=Lock in x", "-f", "body=a\nb", "-f", "head=keeper/core-append", "-f", "base=master")],
    ["a merge commit at the head", api("PUT", `${R}/pulls/12/merge`, "-f", "merge_method=merge", "-f", `sha=${SHA}`)],
    ["the same merge with its fields in another order", api("PUT", `${R}/pulls/12/merge`, "-f", `sha=${SHA}`, "-f", "merge_method=merge")],
  ])("allows %s", (_why, argv) => {
    expect(() => {
      assertAllowedGh(argv, TARGET);
    }).not.toThrow();
  });

  const UP = "repos/archiverjs/node-archiver";
  it.each<[string, string[]]>([
    ["gh pr create, which can default to the upstream parent", ["pr", "create", "--title", "x"]],
    ["gh pr close", ["pr", "close", "1"]],
    ["a call without --hostname", ["api", "--method", "GET", `${R}/pulls/1`]],
    ["another host", ["api", "--hostname", "example.com", "--method", "GET", `${R}/pulls/1`]],
    ["a pull request in the upstream", api("POST", `${UP}/pulls`, "-f", "title=x", "-f", "body=y", "-f", "head=keeper/x", "-f", "base=master")],
    ["a read in the upstream", api("GET", `${UP}/pulls/1`)],
    ["a merge in the upstream", api("PUT", `${UP}/pulls/1/merge`, "-f", "merge_method=merge", "-f", `sha=${SHA}`)],
    ["a cross-repository head", api("POST", `${R}/pulls`, "-f", "title=x", "-f", "body=y", "-f", "head=archiverjs:master", "-f", "base=master")],
    ["another base", api("POST", `${R}/pulls`, "-f", "title=x", "-f", "body=y", "-f", "head=keeper/x", "-f", "base=main")],
    ["an extra field", api("POST", `${R}/pulls`, "-f", "title=x", "-f", "body=y", "-f", "head=keeper/x", "-f", "base=master", "-f", "draft=false")],
    ["a field given twice", api("POST", `${R}/pulls`, "-f", "title=x", "-f", "body=y", "-f", "head=keeper/x", "-f", "head=keeper/y")],
    ["a file field", api("POST", `${R}/pulls`, "-F", "title=@/etc/passwd", "-f", "body=y", "-f", "head=keeper/x", "-f", "base=master")],
    ["an input file", api("POST", `${R}/pulls`, "--input", "pr.json")],
    ["a squash merge", api("PUT", `${R}/pulls/1/merge`, "-f", "merge_method=squash", "-f", `sha=${SHA}`)],
    ["a merge without the head", api("PUT", `${R}/pulls/1/merge`, "-f", "merge_method=merge")],
    ["closing a pull request", api("PATCH", `${R}/pulls/1`, "-f", "state=closed")],
    ["a comment", api("POST", `${R}/issues/1/comments`, "-f", "body=hi")],
    ["an issue", api("POST", `${R}/issues`, "-f", "title=x")],
    ["deleting a branch", api("DELETE", `${R}/git/refs/heads/keeper/x`)],
    ["repository settings", api("PATCH", R, "-f", "allow_merge_commit=false")],
    ["branch protection", api("PUT", `${R}/branches/master/protection`)],
    ["a secret", api("PUT", `${R}/actions/secrets/X`, "-f", "encrypted_value=y")],
    ["a read with a field", api("GET", `${R}/pulls/1`, "-f", "x=y")],
    ["a read off the list", api("GET", `${R}/actions/secrets`)],
    ["a read with a climbing path", api("GET", `${R}/pulls/1/../../../../user`)],
    ["a compare from another branch", api("GET", `${R}/compare/main...${SHA}`)],
    ["a compare with two dots", api("GET", `${R}/compare/${SHA}..${SHA}`)],
    ["a compare in the upstream", api("GET", `${UP}/compare/master...${SHA}`)],
    ["the pull requests of another branch", api("GET", `${R}/pulls?state=all&head=Fahad-Dezloper:master&per_page=100`)],
    ["GraphQL", api("POST", "graphql", "-f", "query=x")],
  ])("refuses %s", (_why, argv) => {
    expect(() => {
      assertAllowedGh(argv, TARGET);
    }).toThrow(WriteRefused);
  });
});

describe("GitHubWriter", () => {
  const ok = (stdout: string): CommandResult => ({ code: 0, signal: null, stdout, stderr: "" });
  const pullJson = (base = FORK) => JSON.stringify({ number: 7, state: "open", merged_at: null, merge_commit_sha: null, head: { ref: "keeper/x", sha: SHA, repo: { full_name: FORK } }, base: { ref: "master", repo: { full_name: base } } });
  const fake = (remoteUrl: string, answer: string, seen: string[][]): RunCommand =>
    (program, args) => {
      seen.push([program, ...args]);
      if (program === "git" && args[0] === "remote") return Promise.resolve(ok(`origin\t${remoteUrl} (fetch)\norigin\t${remoteUrl} (push)\n`));
      if (program === "git" && args[0] === "config") return Promise.resolve({ ...ok(""), code: 1 });
      return Promise.resolve(ok(answer));
    };

  it("pushes and opens a pull request only after checking the clone's remotes", async () => {
    const seen: string[][] = [];
    const writer = new GitHubWriter({ ...TARGET, targetDir: "/t", run: fake(URL, pullJson(), seen) });
    await writer.push("keeper/x", SHA);
    const pull = await writer.createPull({ branch: "keeper/x", title: "t", body: "b" });
    expect(pull.number).toBe(7);
    expect(seen.map((argv) => argv.slice(0, 2).join(" "))).toEqual(["git remote", "git config", "git push", "git remote", "git config", "gh api"]);
    expect(writer.started).toEqual(["git push", `gh POST ${R}/pulls`]);
  });

  it("starts nothing when the target clone points at the upstream", async () => {
    const seen: string[][] = [];
    const writer = new GitHubWriter({ ...TARGET, targetDir: "/t", run: fake("https://github.com/archiverjs/node-archiver.git", pullJson(), seen) });
    await expect(writer.push("keeper/x", SHA)).rejects.toThrow(/upstream/);
    await expect(writer.merge(7, SHA)).rejects.toThrow(/upstream/);
    expect(seen.filter(([program, verb]) => program === "gh" || verb === "push")).toEqual([]);
  });

  it("refuses a pull request whose base is not the fork, and a refused call never starts", async () => {
    const seen: string[][] = [];
    const writer = new GitHubWriter({ ...TARGET, targetDir: "/t", run: fake(URL, pullJson("archiverjs/node-archiver"), seen) });
    await expect(writer.pull(7)).rejects.toThrow(/base is archiverjs/);
    await expect(writer.push("master", SHA)).rejects.toThrow(WriteRefused);
    await expect(writer.push("keeper/x", "not-a-sha")).rejects.toThrow(WriteRefused);
    expect(seen.filter(([, verb]) => verb === "push")).toEqual([]);
  });
});
