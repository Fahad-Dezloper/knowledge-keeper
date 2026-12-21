import { describe, expect, it } from "vitest";
import type { GhCheckRuns, GhPull } from "../gh-writer.ts";
import { createCiPort, createGitHubPort, MergeNotConfirmed, summarizeRuns, toPullRequest, type Writer } from "./github-ports.ts";

const FORK = "Fahad-Dezloper/node-archiver";
const HEAD = "a".repeat(40);
const MERGE = "c".repeat(40);

const ghPull = (over: Partial<GhPull> = {}): GhPull => ({
  number: 5,
  state: "open",
  merged_at: null,
  merge_commit_sha: "d".repeat(40),
  head: { ref: "keeper/core-append", sha: HEAD, repo: { full_name: FORK } },
  base: { ref: "master", repo: { full_name: FORK } },
  ...over,
});

const notUsed = (): never => {
  throw new Error("not used");
};
const writer = (over: Partial<Writer>): Writer => ({
  remoteHead: notUsed,
  push: notUsed,
  pullsFrom: notUsed,
  pull: notUsed,
  pullFiles: notUsed,
  createPull: notUsed,
  merge: notUsed,
  checkRuns: notUsed,
  annotations: notUsed,
  ...over,
});

describe("toPullRequest", () => {
  it("reads open, closed and merged, and keeps the merge commit only once merged", () => {
    expect(toPullRequest(ghPull())).toEqual({ number: 5, branch: "keeper/core-append", headCommit: HEAD, state: "open" });
    expect(toPullRequest(ghPull({ state: "closed" })).state).toBe("closed");
    expect(toPullRequest(ghPull({ state: "closed", merged_at: "2026-12-21T00:00:00Z", merge_commit_sha: MERGE }))).toEqual({ number: 5, branch: "keeper/core-append", headCommit: HEAD, state: "merged", mergeCommit: MERGE });
  });
});

describe("merge", () => {
  const merged = ghPull({ state: "closed", merged_at: "2026-12-21T00:00:00Z", merge_commit_sha: MERGE });

  it("merges at the head and reads it back", async () => {
    const calls: unknown[] = [];
    const port = createGitHubPort(
      writer({
        merge: (number, sha) => {
          calls.push([number, sha]);
          return Promise.resolve({ merged: true, sha: MERGE });
        },
        pull: () => Promise.resolve(merged),
      }),
    );
    await expect(port.merge({ number: 5, headCommit: HEAD })).resolves.toEqual({ mergeCommit: MERGE });
    expect(calls).toEqual([[5, HEAD]]);
  });

  it.each<[string, { merged: boolean; sha: string }, GhPull]>([
    ["GitHub says it did not merge", { merged: false, sha: MERGE }, merged],
    ["it does not show as merged afterwards", { merged: true, sha: MERGE }, ghPull()],
    ["it merged at another head", { merged: true, sha: MERGE }, { ...merged, head: { ...merged.head, sha: "e".repeat(40) } }],
    ["the merge commits disagree", { merged: true, sha: "f".repeat(40) }, merged],
  ])("refuses to call it merged when %s", async (_why, answer, after) => {
    const port = createGitHubPort(writer({ merge: () => Promise.resolve(answer), pull: () => Promise.resolve(after) }));
    await expect(port.merge({ number: 5, headCommit: HEAD })).rejects.toThrow(MergeNotConfirmed);
  });

  it("refuses a pull request that opened at another commit", async () => {
    const port = createGitHubPort(writer({ createPull: () => Promise.resolve(ghPull({ head: { ref: "keeper/core-append", sha: "e".repeat(40), repo: { full_name: FORK } } })) }));
    await expect(port.openPullRequest({ branch: "keeper/core-append", headCommit: HEAD, title: "t", body: "b" })).rejects.toThrow(/not a{40}/);
  });
});

describe("CI for the exact head commit", () => {
  const run = (over: Partial<GhCheckRuns["check_runs"][number]>): GhCheckRuns["check_runs"][number] => ({
    id: 1,
    name: "build (20.x)",
    head_sha: HEAD,
    status: "completed",
    conclusion: "success",
    app: { slug: "github-actions" },
    ...over,
  });
  const runs = (...list: GhCheckRuns["check_runs"]): GhCheckRuns => ({ total_count: list.length, check_runs: list });

  it("is none with no runs, or only runs of other apps or other commits", () => {
    expect(summarizeRuns(runs(), HEAD)).toEqual({ state: "none" });
    expect(summarizeRuns(runs(run({ app: { slug: "sonarqubecloud" } }), run({ head_sha: "e".repeat(40) })), HEAD)).toEqual({ state: "none" });
  });

  it("is pending while any run is not completed, and success when all pass", () => {
    expect(summarizeRuns(runs(run({}), run({ id: 2, name: "build (18.x)", status: "in_progress", conclusion: null })), HEAD)).toEqual({ state: "pending", runs: ["build (20.x)", "build (18.x)"] });
    expect(summarizeRuns(runs(run({}), run({ id: 2, conclusion: "skipped" })), HEAD).state).toBe("success");
  });

  it("brings back each failed run's summary and annotations", async () => {
    const port = createCiPort(
      writer({
        checkRuns: () => Promise.resolve(runs(run({}), run({ id: 2, name: "build (18.x)", conclusion: "failure", output: { title: "1 failing", summary: null } }))),
        annotations: (id) => Promise.resolve(id === 2 ? [{ path: "test/keeper-x.js", start_line: 12, message: "AssertionError: expected 1 to equal 2" }] : []),
      }),
    );
    await expect(port.checks(HEAD)).resolves.toEqual({
      state: "failure",
      runs: ["build (20.x)", "build (18.x)"],
      failures: [{ name: "build (18.x)", conclusion: "failure", details: ["1 failing", "test/keeper-x.js:12: AssertionError: expected 1 to equal 2"] }],
    });
  });

  it("stays pending until every required check has run, and still fails on a failed run", () => {
    const required = ["build (18.x)", "build (20.x)", "sonarcloud"];
    const builds = [run({}), run({ id: 2, name: "build (18.x)" })];
    expect(summarizeRuns(runs(...builds), HEAD, required)).toEqual({ state: "pending", runs: ["build (20.x)", "build (18.x)", "sonarcloud: not started"] });
    expect(summarizeRuns(runs(...builds, run({ id: 3, name: "sonarcloud" })), HEAD, required)).toEqual({ state: "success", runs: ["build (20.x)", "build (18.x)", "sonarcloud"] });
    expect(summarizeRuns(runs(run({}), run({ id: 2, name: "build (18.x)", conclusion: "failure" })), HEAD, required).state).toBe("failure");
    // A required check of another app does not count.
    expect(summarizeRuns(runs(...builds, run({ id: 3, name: "sonarcloud", app: { slug: "sonarqubecloud" } })), HEAD, required).state).toBe("pending");
  });

  it("counts a cancelled or timed-out run as a failure", () => {
    expect(summarizeRuns(runs(run({ conclusion: "cancelled" })), HEAD).state).toBe("failure");
    expect(summarizeRuns(runs(run({ conclusion: "timed_out" })), HEAD).state).toBe("failure");
  });
});
