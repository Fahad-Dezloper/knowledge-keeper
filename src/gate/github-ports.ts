/**
 * The real git, GitHub and CI ports for the Gatekeeper. Everything goes through the allow-listed
 * GitHubWriter, which checks the target clone's remotes and refuses anything outside the fork.
 */
import type { PullRequest } from "../actions.ts";
import type { GhCheckRuns, GhPull, GitHubWriter } from "../gh-writer.ts";
import type { CiFailure, CiPort, CiState, GitHubPort, GitPort } from "../ports.ts";

export type Writer = Pick<GitHubWriter, "remoteHead" | "push" | "pullsFrom" | "pull" | "pullFiles" | "createPull" | "merge" | "checkRuns" | "annotations">;

export class MergeNotConfirmed extends Error {
  override readonly name = "MergeNotConfirmed";
}

export function toPullRequest(pull: GhPull): PullRequest {
  const merged = pull.merged_at !== null;
  return {
    number: pull.number,
    branch: pull.head.ref,
    headCommit: pull.head.sha,
    state: merged ? "merged" : pull.state,
    ...(merged && pull.merge_commit_sha !== null ? { mergeCommit: pull.merge_commit_sha } : {}),
  };
}

export function createGitPort(writer: Writer): GitPort {
  return {
    remoteHead: (branch) => writer.remoteHead(branch),
    push: ({ branch, commit }) => writer.push(branch, commit),
  };
}

export function createGitHubPort(writer: Writer): GitHubPort {
  return {
    pullRequests: async (branch) => (await writer.pullsFrom(branch)).map(toPullRequest),
    openPullRequest: async ({ branch, headCommit, title, body }) => {
      const pull = toPullRequest(await writer.createPull({ branch, title, body }));
      if (pull.headCommit !== headCommit) throw new Error(`Pull request ${String(pull.number)} opened at ${pull.headCommit}, not ${headCommit}`);
      return pull;
    },
    merge: async ({ number, headCommit }) => {
      const answer = await writer.merge(number, headCommit);
      if (!answer.merged) throw new MergeNotConfirmed(`GitHub did not merge pull request ${String(number)}`);
      // Afterwards, read it back: merged, at the head we checked, with the merge commit GitHub named.
      const after = await writer.pull(number);
      if (after.merged_at === null) throw new MergeNotConfirmed(`Pull request ${String(number)} does not show as merged`);
      if (after.head.sha !== headCommit) throw new MergeNotConfirmed(`Pull request ${String(number)} merged at ${after.head.sha}, not ${headCommit}`);
      if (after.merge_commit_sha !== answer.sha) throw new MergeNotConfirmed(`Pull request ${String(number)} names merge commit ${after.merge_commit_sha ?? "none"}, not ${answer.sha}`);
      return { mergeCommit: answer.sha };
    },
    pullFiles: (number) => writer.pullFiles(number),
  };
}

/** Conclusions that do not fail a commit. */
const PASSING = new Set(["success", "skipped", "neutral"]);
/** GitHub Actions is the CI. Other apps' checks (SonarQube's own, for one) are judged elsewhere or not at all. */
const CI_APP = "github-actions";

type CheckRun = GhCheckRuns["check_runs"][number];
export type RunsSummary = Exclude<CiState, { state: "failure" }> | { readonly state: "failure"; readonly runs: readonly string[]; readonly failed: readonly CheckRun[] };

/**
 * GitHub Actions' check runs for exactly `headCommit`. A check named in `required` that has not appeared
 * yet keeps the commit pending: workflows start their runs a moment apart, so green so far is not green.
 */
export function summarizeRuns({ check_runs: all }: GhCheckRuns, headCommit: string, required: readonly string[] = []): RunsSummary {
  const runs = all.filter((run) => run.head_sha === headCommit && (run.app?.slug ?? CI_APP) === CI_APP);
  const names = runs.map(({ name }) => name);
  if (runs.length === 0) return { state: "none" };
  if (runs.some(({ status }) => status !== "completed")) return { state: "pending", runs: names };
  const failed = runs.filter(({ conclusion }) => !PASSING.has(conclusion ?? ""));
  if (failed.length > 0) return { state: "failure", runs: names, failed };
  const missing = required.filter((name) => !names.includes(name));
  if (missing.length > 0) return { state: "pending", runs: [...names, ...missing.map((name) => `${name}: not started`)] };
  return { state: "success", runs: names };
}

export function createCiPort(writer: Writer, required: readonly string[] = []): CiPort {
  return {
    checks: async (headCommit) => {
      const state = summarizeRuns(await writer.checkRuns(headCommit), headCommit, required);
      if (state.state !== "failure") return state;
      const failures: CiFailure[] = [];
      for (const run of state.failed) {
        const notes = await writer.annotations(run.id).catch(() => []);
        failures.push({
          name: run.name,
          conclusion: run.conclusion ?? "unknown",
          details: [run.output?.title ?? "", run.output?.summary ?? "", ...notes.map(({ path, start_line, message }) => `${path}:${String(start_line ?? "?")}: ${message ?? ""}`)]
            .map((text) => text.trim())
            .filter((text) => text !== "")
            .map((text) => text.slice(0, 2_000)),
        });
      }
      return { state: "failure", runs: state.runs, failures };
    },
  };
}
