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
  /** Must refuse if the pull request's head is no longer `headCommit`. */
  merge(request: { readonly number: number; readonly headCommit: string }): Promise<{ readonly mergeCommit: string }>;
}

/** Read-only on purpose (rule 6). `NONE` means no result yet, which is never a pass. */
export interface SonarPort {
  gate(request: { readonly pullRequest: number; readonly headCommit: string }): Promise<Gate>;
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
  readonly tirion: TirionPort;
  readonly investigator: InvestigatorPort;
}

export interface ActionContext extends Pick<Ports, "git" | "github" | "tirion" | "investigator"> {
  readonly processes: Pick<ProcessRegistry, "track">;
}
