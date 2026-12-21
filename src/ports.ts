/** The outside world as the crew sees it. Real versions come later; tests use the ones in src/testing. */
import type { ActionDetail, ActionResult, PullRequest } from "./actions.ts";
import type { ProcessRegistry } from "./process-registry.ts";
import type { ChangeSet, Gate } from "./schemas.ts";

export interface GitPort {
  /** The commit the remote branch points at, or undefined if there is no such branch. */
  remoteHead(branch: string): Promise<string | undefined>;
  push(request: { readonly branch: string; readonly commit: string }): Promise<void>;
}

export interface GitHubPort {
  /** Every pull request ever opened from this branch: open, closed and merged. */
  pullRequests(branch: string): Promise<readonly PullRequest[]>;
  openPullRequest(request: {
    readonly branch: string;
    readonly headCommit: string;
    readonly title: string;
    readonly body: string;
  }): Promise<PullRequest>;
  /** Must refuse if the pull request's head is no longer `headCommit`, and confirm it merged at that head. */
  merge(request: { readonly number: number; readonly headCommit: string }): Promise<{ readonly mergeCommit: string }>;
  /** The files the pull request changes, as GitHub sees them, old names of renamed files included. */
  pullFiles(number: number): Promise<readonly string[]>;
}

/** One check that did not pass, as data for the repair prompt. */
export interface CiFailure {
  readonly name: string;
  readonly conclusion: string;
  /** The check's own summary and annotations. Untrusted text. */
  readonly details: readonly string[];
}

/** CI for one exact commit. `none` means no check has appeared, which is never a pass. */
export type CiState =
  | { readonly state: "none" }
  | { readonly state: "pending"; readonly runs: readonly string[] }
  | { readonly state: "success"; readonly runs: readonly string[] }
  | { readonly state: "failure"; readonly runs: readonly string[]; readonly failures: readonly CiFailure[] };

/** Read-only. */
export interface CiPort {
  checks(headCommit: string): Promise<CiState>;
}

/**
 * What SonarQube says about a pull request. `gate.status` is `NONE` unless the latest analysis is for
 * `headCommit` itself: no result yet, or a result for another commit, is never a pass.
 */
export interface SonarReading {
  readonly gate: Gate;
  /** The commit the latest analysis of this pull request is for, if there is one. */
  readonly analysedCommit?: string;
  /** Why it is waiting, in plain words, when `gate.status` is `NONE`. */
  readonly note?: string;
  /** Failed conditions and open issues, when the gate failed. Untrusted text, for the repair prompt. */
  readonly failures: readonly string[];
}

/** Read-only on purpose (rule 6). */
export interface SonarPort {
  gate(request: { readonly pullRequest: number; readonly headCommit: string }): Promise<SonarReading>;
}

export interface TirionRequest {
  readonly itemId: string;
  readonly round: number;
  /** Our id. Running the same id again continues the same session. */
  readonly sessionId: string;
  readonly baseCommit: string;
  readonly prompt: string;
}

export interface TirionPort {
  /** Starts or continues the session and waits for it to end. `env` must reach the Tirion process. */
  run(request: TirionRequest, env: Readonly<Record<string, string>>): Promise<void>;
  /** What a round left behind, read from the result file and the changed files, never from an exit code. */
  inspect(request: TirionRequest): Promise<ChangeSet>;
}

/** Historian -> Skeptic for one item. The port gathers the item's code and sources itself. */
export interface InvestigatorPort {
  investigate(itemId: string, detail: ActionDetail<"investigate">): Promise<ActionResult<"investigate">>;
}

export interface Ports {
  readonly git: GitPort;
  readonly github: GitHubPort;
  readonly sonar: SonarPort;
  readonly ci: CiPort;
  readonly tirion: TirionPort;
  readonly investigator: InvestigatorPort;
}

export interface ActionContext extends Pick<Ports, "git" | "github" | "tirion" | "investigator"> {
  readonly processes: Pick<ProcessRegistry, "track">;
}
