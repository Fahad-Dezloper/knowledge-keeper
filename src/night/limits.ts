/**
 * The night's limits, SPEC section 7: a deadline that a resume never moves, waits that never pass it, a
 * usage-limit pause that waits and goes on, and growing waits after three infrastructure failures in a row.
 */
import { CommandError } from "../command.ts";
import { ClaudeCodeError } from "../crew/claude-code-provider.ts";
import type { Clock } from "../gate/gatekeeper.ts";
import { SonarUnavailable } from "../gate/sonar-gate.ts";
import { ParkedActionError, StepFailedError } from "../item/workflow.ts";
import type { NightRecord } from "../ledger.ts";
import { LeftoverProcessError } from "../process-registry.ts";
import { UnknownResultError } from "../reconcile.ts";
import { UsageLimitPause } from "../scribe/report.ts";

const MINUTE = 60_000;

/** The night's end came. Whatever was running stops cleanly and keeps its checkpoint. */
export class DeadlineReached extends Error {
  override readonly name = "DeadlineReached";
}

/** The deadline the first start recorded, in milliseconds, or undefined before the first start. */
export function recordedDeadline(records: readonly NightRecord[]): number | undefined {
  const start = records.find(({ event }) => event === "start");
  return start?.deadline === undefined ? undefined : Date.parse(start.deadline);
}

/** The Gatekeeper's clock with a deadline: a wait that would pass it throws instead of sleeping. */
export function deadlineClock(clock: Clock, deadline: number): Clock {
  return {
    now: () => clock.now(),
    sleep: async (ms) => {
      if (clock.now() + ms > deadline) throw new DeadlineReached("The night's deadline came during a wait");
      await clock.sleep(ms);
    },
  };
}

/** After the `n`th pause in a row with no reset time: 5, 10, 20, 40, then 60 minutes. */
export function pauseBackoffMs(n: number): number {
  const steps = [5, 10, 20, 40, 60];
  return (steps[Math.min(Math.max(n, 1), steps.length) - 1] ?? 60) * MINUTE;
}

/** When a pause ends: the reset time if the provider gave one, else the backoff from when it began. */
export function pauseEndsAt(pause: { readonly at: string; readonly resumeAt?: string | undefined }, n: number): number {
  if (pause.resumeAt !== undefined) return Date.parse(pause.resumeAt);
  return Date.parse(pause.at) + pauseBackoffMs(n);
}

/** After the `streak`th infrastructure failure in a row: none for the first two, then 2, 4, 8 … up to 30 minutes. */
export function infraBackoffMs(streak: number): number {
  if (streak < 3) return 0;
  return Math.min(2 ** (streak - 2), 30) * MINUTE;
}

/** How many infrastructure failures in a row on one item end it as gave-up, so one item cannot hold the night. */
export const INFRA_GIVE_UP = 6;

export type ErrorKind = "pause" | "deadline" | "parked" | "infra" | "fatal";

const NETWORK = /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE)\b|fetch failed|socket hang up|network/i;

/**
 * What an error from one item means for the night. Network, `gh` and git failures, leftover processes, an
 * unknown Tirion result and a failed step are infrastructure: the same item is tried again. Anything else is
 * a reason the item cannot go on, and it gives up.
 */
export function classify(error: unknown): ErrorKind {
  if (error instanceof UsageLimitPause) return "pause";
  if (error instanceof DeadlineReached) return "deadline";
  if (error instanceof ParkedActionError) return "parked";
  if (
    error instanceof LeftoverProcessError ||
    error instanceof StepFailedError ||
    error instanceof UnknownResultError ||
    error instanceof CommandError ||
    error instanceof SonarUnavailable ||
    error instanceof ClaudeCodeError
  ) {
    return "infra";
  }
  if (error instanceof Error && (NETWORK.test(error.message) || NETWORK.test((error as NodeJS.ErrnoException).code ?? ""))) return "infra";
  return "fatal";
}

/** Sleeps until `until`, but never past the deadline. True if it stopped at the deadline. */
export async function waitUntil(clock: Clock, until: number, deadline: number): Promise<boolean> {
  const end = Math.min(until, deadline);
  const ms = end - clock.now();
  if (ms > 0) await clock.sleep(ms);
  return until > deadline;
}
