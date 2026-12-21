/**
 * One night's shift, everything injected so tests can drive it: open → log the recovery → measure → work
 * through the ranked items one at a time → retry each parked item once → measure → stop.
 *
 * It survives a kill anywhere: what it did is read back from the ledger, so a resume keeps the deadline,
 * counts the items already started against `--max-items`, continues the item that was running from its
 * checkpoint, and never runs a retry twice.
 */
import type { Location } from "../crew/assemble.ts";
import type { Clock } from "../gate/gatekeeper.ts";
import { STEP_NAMES, type StepName } from "../item/workflow.ts";
import type { Ledger, NightRecord, TestCounts } from "../ledger.ts";
import type { Night } from "../night.ts";
import type { Verdict, WorkItem } from "../schemas.ts";
import { UsageLimitPause } from "../scribe/report.ts";
import { classify, deadlineClock, DeadlineReached, INFRA_GIVE_UP, infraBackoffMs, pauseBackoffMs, pauseEndsAt, recordedDeadline, waitUntil } from "./limits.ts";

/** The top of the ranked list, worked on first. The rest follow: the next-ranked functions. */
export const TOP_ITEMS = 30;
export const RETRY_SUFFIX = "-retry";

export type Attempt = "first" | "retry-gate" | "retry-new";
export type Level = "INFO" | "START" | "STOP" | "STEP" | "ITEM" | "PAUSE" | "INFRA" | "RESUME" | "CRASH" | "DEADLINE" | "ERROR" | "MEASURE";

export interface ShiftLog {
  line(level: Level, step: string | undefined, item: string | undefined, message: string): void;
}

export interface RankedItem {
  readonly item: WorkItem;
  readonly location: Location;
}

export interface RunRequest {
  readonly item: WorkItem;
  readonly location: Location;
  /** The workflow's checkpoint key: the item id, `<id>-retry`, or `<id>#retry`. */
  readonly workflowKey: string;
  /** The id actions, sessions and branches use: the item id, or `<id>-retry` for a new attempt. */
  readonly actionKey: string;
  readonly attempt: Attempt;
  /** A gate-only retry: the finished run's last bag. */
  readonly retryGateFrom?: Readonly<Record<string, unknown>>;
  readonly wrap: (name: StepName, run: () => Promise<Readonly<Record<string, unknown>>>) => Promise<Readonly<Record<string, unknown>>>;
  /** The Gatekeeper's clock, stopped at the deadline. */
  readonly clock: Clock;
}

export interface Progress {
  readonly step: StepName;
  readonly item: string;
  readonly pid: number;
  readonly since: string;
}

export interface ChaosKill {
  readonly at: string;
  readonly step?: string;
  readonly item?: string;
  readonly pid?: number;
}

export interface ShiftDeps {
  readonly ledger: Pick<Ledger, "night" | "nightRecords" | "pauses" | "pause" | "verdict" | "verdictFor">;
  readonly recovery: Night["recovery"];
  readonly items: readonly RankedItem[];
  readonly hours: number;
  readonly maxItems?: number;
  readonly pid: number;
  readonly clock: Clock;
  readonly log: ShiftLog;
  readonly runItem: (request: RunRequest) => Promise<void>;
  /** The saved checkpoint of a workflow key: its finished steps, and its last bag once finished. */
  readonly checkpointOf: (workflowKey: string) => { readonly completed: readonly string[]; readonly finishedBag?: Readonly<Record<string, unknown>> } | undefined;
  /** Measures the target's tests: before on the base commit, after on the fork's base branch. Undefined if it could not. */
  readonly measure: (phase: "before" | "after") => Promise<{ readonly commit: string; readonly tests: TestCounts } | undefined>;
  /** The chaos script's kills, from `chaos.jsonl`. */
  readonly chaosKills: () => readonly ChaosKill[];
  /** Where the night is right now, for the chaos script. Undefined between steps. */
  readonly progress: (state: Progress | undefined) => void;
}

export type StopReason = "finished" | "deadline" | "max-items";

export interface ShiftResult {
  readonly reason: StopReason;
  readonly deadline: number;
}

interface Work {
  readonly ranked: RankedItem;
  readonly workflowKey: string;
  readonly actionKey: string;
  readonly attempt: Attempt;
  readonly retryGateFrom?: Readonly<Record<string, unknown>>;
}

const seconds = (ms: number): string => (ms / 1_000).toFixed(1);
const iso = (ms: number): string => new Date(ms).toISOString();
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function runShift(deps: ShiftDeps): Promise<ShiftResult> {
  const { ledger, clock, log } = deps;
  const records = (): readonly NightRecord[] => ledger.nightRecords();
  const isResume = records().some(({ event }) => event === "start");

  // The deadline: set by the first start only.
  let deadline = recordedDeadline(records());
  if (deadline === undefined) {
    deadline = clock.now() + Math.round(deps.hours * 3_600_000);
    ledger.night({ event: "start", pid: deps.pid, hours: deps.hours, deadline: iso(deadline), ...(deps.maxItems === undefined ? {} : { maxItems: deps.maxItems }) });
    log.line("START", undefined, undefined, `night started at ${iso(clock.now())}; deadline ${iso(deadline)} (${String(deps.hours)} h)${deps.maxItems === undefined ? "" : `; at most ${String(deps.maxItems)} items`}`);
  } else {
    ledger.night({ event: "resume", pid: deps.pid });
    log.line("RESUME", undefined, undefined, `night resumed at ${iso(clock.now())}; deadline stays ${iso(deadline)}`);
  }
  const end = deadline;
  recordCrashes(deps, isResume);
  logRecovery(deps);

  // The target's test count, once per night.
  if (!records().some(({ event, phase }) => event === "measure" && phase === "before")) await measure(deps, "before");

  let streak = infraStreak(records());
  const resumedKeys = new Set<string>();

  const stop = async (reason: StopReason): Promise<ShiftResult> => {
    deps.progress(undefined);
    if (reason === "deadline") log.line("DEADLINE", undefined, undefined, `deadline ${iso(end)} reached; stopping cleanly, checkpoints kept`);
    const lastEnd = records().findLast(({ event }) => event === "item-end");
    const measuredAfter = records().findLast(({ event, phase }) => event === "measure" && phase === "after");
    if (measuredAfter === undefined || (lastEnd !== undefined && lastEnd.at > measuredAfter.at)) await measure(deps, "after");
    ledger.night({ event: "stop", reason });
    log.line("STOP", undefined, undefined, `night stopped at ${iso(clock.now())}: ${reason}`);
    return { reason, deadline: end };
  };

  // A kill during a pause wait: wait out the rest of it before going on.
  const pending = pendingPause(deps);
  if (pending !== undefined && pending.until > clock.now()) {
    log.line("PAUSE", undefined, pending.itemId, `still paused after a restart; waiting until ${iso(Math.min(pending.until, end))}`);
    if (await waitUntil(clock, pending.until, end)) return stop("deadline");
  }

  let announcedRest = false;
  for (;;) {
    if (clock.now() >= end) return stop("deadline");
    const next = nextWork(deps);
    if (next.kind === "done") return stop(next.reason);
    const work = next.work;
    const { item } = work.ranked;
    if (!announcedRest && work.attempt === "first" && deps.items.findIndex(({ item: { id } }) => id === item.id) >= TOP_ITEMS) {
      announcedRest = true;
      log.line("INFO", undefined, undefined, `the top ${String(TOP_ITEMS)} are done; going on with the next-ranked functions`);
    }
    let started = records().find(({ event, key }) => event === "item-start" && key === work.workflowKey);
    if (started === undefined) {
      started = ledger.night({ event: "item-start", itemId: item.id, key: work.workflowKey, attempt: work.attempt });
      log.line("ITEM", undefined, work.workflowKey, `start (${work.attempt}): ${item.functionName} in ${item.file}, score ${String(item.score)}`);
    } else if (!resumedKeys.has(work.workflowKey)) {
      log.line("ITEM", undefined, work.workflowKey, `continue (${work.attempt}) from its checkpoint`);
    }
    const firstStep = { seen: resumedKeys.has(work.workflowKey) };
    resumedKeys.add(work.workflowKey);

    const wrap: RunRequest["wrap"] = async (name, run) => {
      if (clock.now() >= end) throw new DeadlineReached(`The night's deadline came before ${name}`);
      if (!firstStep.seen) {
        firstStep.seen = true;
        const skipped = STEP_NAMES.slice(0, STEP_NAMES.indexOf(name));
        if (skipped.length > 0) log.line("RESUME", name, work.workflowKey, `RESUME skipped finished steps ${skipped.join(", ")} for ${work.workflowKey}`);
      }
      const at = clock.now();
      deps.progress({ step: name, item: work.workflowKey, pid: deps.pid, since: iso(at) });
      log.line("STEP", name, work.workflowKey, "start");
      try {
        const result = await run();
        log.line("STEP", name, work.workflowKey, `done in ${seconds(clock.now() - at)} s`);
        return result;
      } catch (error) {
        log.line("STEP", name, work.workflowKey, `stopped after ${seconds(clock.now() - at)} s: ${message(error).slice(0, 300)}`);
        throw error;
      }
    };

    const finish = (outcome: Verdict["outcome"], reason?: string): void => {
      const durationMs = Math.max(0, clock.now() - Date.parse(started.at));
      ledger.night({ event: "item-end", itemId: item.id, key: work.workflowKey, attempt: work.attempt, durationMs, outcome, ...(reason === undefined ? {} : { reason: reason.slice(0, 500) }) });
      log.line("ITEM", undefined, work.workflowKey, `end: ${outcome}${reason === undefined ? "" : ` (${reason.slice(0, 200)})`} after ${seconds(durationMs)} s`);
      streak = 0;
    };
    const decide = (verdict: Verdict): void => {
      const known = ledger.verdictFor(item.id);
      if (known?.outcome === "merged") return;
      if (known !== undefined && JSON.stringify(known) === JSON.stringify(verdict)) return;
      ledger.verdict(verdict);
    };

    try {
      await deps.runItem({
        item,
        location: work.ranked.location,
        workflowKey: work.workflowKey,
        actionKey: work.actionKey,
        attempt: work.attempt,
        ...(work.retryGateFrom === undefined ? {} : { retryGateFrom: work.retryGateFrom }),
        wrap,
        clock: deadlineClock(clock, end),
      });
      deps.progress(undefined);
      const verdict = ledger.verdictFor(item.id);
      if (verdict === undefined) {
        decide({ outcome: "gave-up", itemId: item.id, reason: "the workflow finished without a verdict" });
        finish("gave-up", "the workflow finished without a verdict");
      } else {
        finish(verdict.outcome, "reason" in verdict ? verdict.reason : undefined);
      }
    } catch (error) {
      deps.progress(undefined);
      const kind = classify(error);
      if (kind === "deadline") return stop("deadline");
      if (kind === "pause") {
        const pause = error as UsageLimitPause;
        ledger.pause(item.id, pause.message, pause.resumeAt);
        const n = pausesInARow(deps, item.id);
        const until = pause.resumeAt === undefined ? clock.now() + pauseBackoffMs(n) : Date.parse(pause.resumeAt);
        log.line("PAUSE", undefined, work.workflowKey, `${pause.message}; waiting until ${iso(Math.min(until, end))}, then continuing the same item`);
        if (await waitUntil(clock, until, end)) return stop("deadline");
        continue;
      }
      if (kind === "parked") {
        decide({ outcome: "parked", itemId: item.id, reason: message(error) });
        finish("parked", message(error));
        continue;
      }
      if (kind === "infra") {
        streak += 1;
        const onItem = infraOnItem(records(), item.id) + 1;
        ledger.night({ event: "infra-failure", itemId: item.id, key: work.workflowKey, reason: message(error).slice(0, 500), streak });
        if (onItem >= INFRA_GIVE_UP) {
          log.line("INFRA", undefined, work.workflowKey, `${message(error).slice(0, 300)}; ${String(onItem)} in a row on this item, giving it up`);
          const reason = `${String(onItem)} infrastructure failures in a row; the last: ${message(error).slice(0, 300)}`;
          decide({ outcome: "gave-up", itemId: item.id, reason });
          finish("gave-up", reason);
          continue;
        }
        const waitMs = infraBackoffMs(streak);
        log.line("INFRA", undefined, work.workflowKey, `${message(error).slice(0, 300)}; ${String(streak)} in a row${waitMs > 0 ? `, waiting ${String(waitMs / 60_000)} min` : ""}, then trying the same item again`);
        if (waitMs > 0 && (await waitUntil(clock, clock.now() + waitMs, end))) return stop("deadline");
        continue;
      }
      log.line("ERROR", undefined, work.workflowKey, `gave up: ${message(error).slice(0, 300)}`);
      decide({ outcome: "gave-up", itemId: item.id, reason: message(error).slice(0, 500) || "unknown error" });
      finish("gave-up", message(error));
    }
  }
}

function recordCrashes(deps: ShiftDeps, isResume: boolean): void {
  const recorded = new Set(deps.ledger.nightRecords().flatMap(({ event, killedAt }) => (event === "crash" && killedAt !== undefined ? [killedAt] : [])));
  const fresh = deps.chaosKills().filter(({ at }) => !recorded.has(new Date(at).toISOString()));
  for (const kill of fresh) {
    const item = kill.item !== undefined && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(kill.item) ? kill.item : undefined;
    deps.ledger.night({
      event: "crash",
      source: "chaos",
      killedAt: new Date(kill.at).toISOString(),
      ...(kill.step === undefined || kill.step === "" || kill.step === "-" ? {} : { step: kill.step }),
      ...(item === undefined ? {} : { itemId: item }),
      ...(kill.pid === undefined ? {} : { pid: kill.pid }),
    });
    deps.log.line("CRASH", kill.step, kill.item, `killed with SIGKILL at ${new Date(kill.at).toISOString()} (pid ${String(kill.pid ?? "?")}); resumed`);
  }
  const reclaimed = deps.recovery.reclaimedFrom;
  if (fresh.length === 0 && isResume && reclaimed !== undefined) {
    deps.ledger.night({ event: "crash", source: "lock", pid: reclaimed, reason: `the lock was taken from dead pid ${String(reclaimed)}` });
    deps.log.line("CRASH", undefined, undefined, `the last run (pid ${String(reclaimed)}) died without releasing the lock; resumed`);
  }
}

function logRecovery(deps: ShiftDeps): void {
  const { recovery, log } = deps;
  if (recovery.reclaimedFrom !== undefined) log.line("INFO", undefined, undefined, `reclaimed the lock from dead pid ${String(recovery.reclaimedFrom)}`);
  if (recovery.ledgerLines > 0) log.line("INFO", undefined, undefined, `repaired ${String(recovery.ledgerLines)} half-written ledger lines`);
  const stopped = recovery.stopped.flatMap(({ itemId, stopped: list }) => list.map(({ pid }) => `${itemId}:${String(pid)}`));
  if (stopped.length > 0) log.line("INFO", undefined, undefined, `stopped ${String(stopped.length)} leftover processes: ${stopped.join(", ")}`);
  for (const { id, state, reason } of recovery.reconciled) log.line("INFO", undefined, undefined, `reconciled ${id}: ${state}${reason === undefined ? "" : ` (${reason})`}`);
}

async function measure(deps: ShiftDeps, phase: "before" | "after"): Promise<void> {
  try {
    const found = await deps.measure(phase);
    if (found === undefined) {
      deps.log.line("MEASURE", undefined, undefined, `${phase}: not measured`);
      return;
    }
    deps.ledger.night({ event: "measure", phase, commit: found.commit, tests: found.tests });
    deps.log.line("MEASURE", undefined, undefined, `${phase} at ${found.commit.slice(0, 12)}: ${String(found.tests.passes)} passing, ${String(found.tests.failures)} failing, ${String(found.tests.pending)} pending`);
  } catch (error) {
    deps.log.line("MEASURE", undefined, undefined, `${phase}: could not measure: ${message(error).slice(0, 300)}`);
  }
}

type Next = { readonly kind: "work"; readonly work: Work } | { readonly kind: "done"; readonly reason: StopReason };

/** What to do next, read from the ledger, so a resume picks the same. */
export function nextWork(deps: Pick<ShiftDeps, "ledger" | "items" | "maxItems" | "checkpointOf">): Next {
  const records = deps.ledger.nightRecords();
  const startedKeys = new Map<string, NightRecord>();
  for (const record of records) if (record.event === "item-start" && record.key !== undefined && !startedKeys.has(record.key)) startedKeys.set(record.key, record);
  const ended = new Set(records.flatMap(({ event, key }) => (event === "item-end" && key !== undefined ? [key] : [])));
  const byId = new Map(deps.items.map((ranked) => [ranked.item.id, ranked]));

  // First, an item that was running when the last process died.
  for (const [key, record] of startedKeys) {
    if (ended.has(key)) continue;
    const ranked = record.itemId === undefined ? undefined : byId.get(record.itemId);
    if (ranked === undefined || record.attempt === undefined) continue;
    return { kind: "work", work: workFor(deps, ranked, record.attempt) };
  }
  const full = deps.maxItems !== undefined && startedKeys.size >= deps.maxItems;
  // Then the ranked list: the top first, then the next-ranked functions.
  for (const ranked of deps.items) {
    if (startedKeys.has(ranked.item.id) || deps.ledger.verdictFor(ranked.item.id) !== undefined) continue;
    if (full) return { kind: "done", reason: "max-items" };
    return { kind: "work", work: workFor(deps, ranked, "first") };
  }
  // Then one retry of each parked item.
  for (const ranked of deps.items) {
    const verdict = deps.ledger.verdictFor(ranked.item.id);
    if (verdict?.outcome !== "parked") continue;
    const { id } = ranked.item;
    if (startedKeys.has(`${id}#retry`) || startedKeys.has(`${id}${RETRY_SUFFIX}`)) continue;
    if (`${id}${RETRY_SUFFIX}`.length > 60) continue;
    if (full) return { kind: "done", reason: "max-items" };
    const withPull = verdict.pullRequest !== undefined && deps.checkpointOf(id)?.finishedBag !== undefined;
    return { kind: "work", work: workFor(deps, ranked, withPull ? "retry-gate" : "retry-new") };
  }
  return { kind: "done", reason: "finished" };
}

function workFor(deps: Pick<ShiftDeps, "checkpointOf">, ranked: RankedItem, attempt: Attempt): Work {
  const { id } = ranked.item;
  if (attempt === "first") return { ranked, workflowKey: id, actionKey: id, attempt };
  if (attempt === "retry-new") return { ranked, workflowKey: `${id}${RETRY_SUFFIX}`, actionKey: `${id}${RETRY_SUFFIX}`, attempt };
  const bag = deps.checkpointOf(id)?.finishedBag;
  return { ranked, workflowKey: `${id}#retry`, actionKey: id, attempt, ...(bag === undefined ? {} : { retryGateFrom: bag }) };
}

/** Infrastructure failures since the last item ended. */
function infraStreak(records: readonly NightRecord[]): number {
  let streak = 0;
  for (const { event } of records) {
    if (event === "item-end") streak = 0;
    if (event === "infra-failure") streak += 1;
  }
  return streak;
}

function infraOnItem(records: readonly NightRecord[], itemId: string): number {
  let count = 0;
  for (const record of records) {
    if (record.itemId !== itemId) continue;
    if (record.event === "item-end") count = 0;
    if (record.event === "infra-failure") count += 1;
  }
  return count;
}

function lastEndOf(deps: Pick<ShiftDeps, "ledger">, itemId: string): string {
  return deps.ledger.nightRecords().findLast((record) => record.event === "item-end" && record.itemId === itemId)?.at ?? "";
}

/** Pauses for this item since it last ended: the backoff grows with each. */
function pausesInARow(deps: Pick<ShiftDeps, "ledger">, itemId: string): number {
  const since = lastEndOf(deps, itemId);
  return deps.ledger.pauses().filter((pause) => pause.itemId === itemId && pause.at > since).length;
}

/** The last pause, if its item has not ended since: a kill came during its wait. */
function pendingPause(deps: Pick<ShiftDeps, "ledger">): { readonly itemId: string; readonly until: number } | undefined {
  const last = deps.ledger.pauses().at(-1);
  if (last === undefined || last.at <= lastEndOf(deps, last.itemId)) return undefined;
  return { itemId: last.itemId, until: pauseEndsAt(last, pausesInARow(deps, last.itemId)) };
}
