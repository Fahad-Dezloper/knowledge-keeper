import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommandError } from "../command.ts";
import { STEP_NAMES } from "../item/workflow.ts";
import { Ledger } from "../ledger.ts";
import { createRedactor } from "../redact.ts";
import type { WorkItem } from "../schemas.ts";
import { UsageLimitPause } from "../scribe/report.ts";
import { DeadlineReached, infraBackoffMs, pauseBackoffMs } from "./limits.ts";
import { runShift, TOP_ITEMS, type RankedItem, type RunRequest, type ShiftDeps } from "./shift.ts";

const MIN = 60_000;
const BASE = "a".repeat(40);
const T0 = Date.parse("2026-12-22T00:00:00.000Z");

const ranked = (count: number): RankedItem[] =>
  Array.from({ length: count }, (_, index) => ({
    item: { id: `item-${String(index + 1)}`, file: "lib/core.js", functionName: `f${String(index + 1)}`, baseCommit: BASE, score: count - index, signals: {} } satisfies WorkItem,
    location: { startLine: 1, endLine: 2 },
  }));

class FakeClock {
  now_ = T0;
  readonly sleeps: number[] = [];
  now = (): number => this.now_;
  sleep = (ms: number): Promise<void> => {
    this.sleeps.push(ms);
    this.now_ += ms;
    return Promise.resolve();
  };
}

class Crash extends Error {}

describe("the shift", () => {
  let dir: string;
  let ledger: Ledger;
  let clock: FakeClock;
  let lines: string[];
  let runs: RunRequest[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kk-shift-"));
    clock = new FakeClock();
    lines = [];
    runs = [];
    ledger = new Ledger(join(dir, "ledger.jsonl"), createRedactor([]));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const reopen = (): void => {
    ledger = new Ledger(join(dir, "ledger.jsonl"), createRedactor([]));
  };

  /** Runs every step through `wrap`, then records `outcome`, unless `act` says otherwise. */
  const deps = (overrides: Partial<ShiftDeps> & { act?: (request: RunRequest) => Promise<void> } = {}): ShiftDeps => ({
    ledger,
    recovery: { reclaimedFrom: undefined, ledgerLines: 0, stopped: [], reconciled: [] },
    items: ranked(3),
    hours: 6,
    pid: 4242,
    clock,
    log: {
      line: (level, step, item, message) => {
        if (overrides.log === undefined) lines.push(`${level} ${step ?? "-"} ${item ?? "-"} ${message}`);
      },
    },
    runItem: async (request) => {
      runs.push(request);
      if (overrides.act !== undefined) {
        await overrides.act(request);
        return;
      }
      for (const name of STEP_NAMES) await request.wrap(name, () => Promise.resolve({}));
      ledger.verdict({ outcome: "merged", itemId: request.item.id, pullRequest: 1, headCommit: BASE, gate: { status: "OK", commit: BASE }, checks: { allowedPaths: true, passingRuns: 3, canFail: true }, ci: { status: "success", commit: BASE } });
    },
    checkpointOf: () => undefined,
    measure: (phase) => Promise.resolve({ commit: BASE, tests: { passes: phase === "before" ? 10 : 13, failures: 0, pending: 1 } }),
    chaosKills: () => [],
    progress: () => undefined,
    ...overrides,
  });

  const events = (): string[] => ledger.nightRecords().map(({ event, key }) => (key === undefined ? event : `${event}:${key}`));

  it("works the top 30 first, then the next-ranked, skipping items with a verdict, then retries each parked item once", async () => {
    const items = ranked(TOP_ITEMS + 2);
    ledger.verdict({ outcome: "merged", itemId: "item-2", pullRequest: 9, headCommit: BASE, gate: { status: "OK", commit: BASE }, checks: { allowedPaths: true, passingRuns: 3, canFail: true }, ci: { status: "success", commit: BASE } });
    const bag = { item: items[2]?.item, pull: { number: 3, branch: "keeper/item-3", headCommit: BASE, state: "open" } };
    const act = (request: RunRequest): Promise<void> => {
      const { id } = request.item;
      if (request.attempt === "first" && id === "item-3") ledger.verdict({ outcome: "parked", itemId: id, reason: "no CI checks appeared within 10 min", pullRequest: 3, headCommit: BASE });
      else if (request.attempt === "first" && id === "item-4") ledger.verdict({ outcome: "parked", itemId: id, reason: "checks failed: run 1 failed" });
      else if (request.attempt === "first") ledger.verdict({ outcome: "gave-up", itemId: id, reason: "done for the test" });
      return Promise.resolve();
    };
    const checkpointOf = (key: string) => (key === "item-3" ? { completed: [...STEP_NAMES], finishedBag: bag } : undefined);
    const result = await runShift(deps({ items, act, checkpointOf }));
    expect(result.reason).toBe("finished");
    const order = runs.map(({ workflowKey }) => workflowKey);
    expect(order.slice(0, 3)).toEqual(["item-1", "item-3", "item-4"]);
    expect(order).not.toContain("item-2");
    expect(order.slice(-2)).toEqual(["item-3#retry", "item-4-retry"]);
    expect(runs.find(({ workflowKey }) => workflowKey === "item-3#retry")).toMatchObject({ actionKey: "item-3", attempt: "retry-gate", retryGateFrom: bag });
    expect(runs.find(({ workflowKey }) => workflowKey === "item-4-retry")).toMatchObject({ actionKey: "item-4-retry", attempt: "retry-new" });
    expect(lines.some((line) => line.includes(`the top ${String(TOP_ITEMS)} are done`))).toBe(true);

    // A second run of the same night never retries again.
    runs = [];
    reopen();
    await runShift(deps({ items, act, checkpointOf }));
    expect(runs).toEqual([]);
  });

  it("counts --max-items across a crash and a resume, and continues the item that was running", async () => {
    const crashOn = { count: 0 };
    const crashing = deps({
      maxItems: 2,
      log: {
        line: (level, _step, _item, message) => {
          if (level === "ITEM" && message.startsWith("start") && (crashOn.count += 1) === 2) throw new Crash("killed");
        },
      },
    });
    await expect(runShift(crashing)).rejects.toThrow(Crash);
    expect(events()).toEqual(["start", "measure", "item-start:item-1", "item-end:item-1", "item-start:item-2"]);
    reopen();
    runs = [];
    const result = await runShift(deps({ maxItems: 2 }));
    expect(result.reason).toBe("max-items");
    expect(runs.map(({ workflowKey }) => workflowKey)).toEqual(["item-2"]);
    expect(ledger.nightRecords().filter(({ event }) => event === "item-start")).toHaveLength(2);
    expect(ledger.nightRecords().filter(({ event }) => event === "start")).toHaveLength(1);
    expect(lines.some((line) => line.includes("item-2 continue"))).toBe(true);
  });

  it("keeps the first deadline on a resume, and stops between steps when it comes, keeping the item open", async () => {
    await runShift(deps({ hours: 1, items: [] }));
    const deadline = ledger.nightRecords()[0]?.deadline;
    clock.now_ += 30 * MIN;
    reopen();
    const act = async (request: RunRequest): Promise<void> => {
      await request.wrap("select", () => {
        clock.now_ += 40 * MIN;
        return Promise.resolve({});
      });
      await request.wrap("investigate", () => Promise.resolve({}));
    };
    const result = await runShift(deps({ hours: 6, act }));
    expect(result.reason).toBe("deadline");
    expect(new Date(result.deadline).toISOString()).toBe(deadline);
    expect(events().at(-1)).toBe("stop");
    expect(events()).toContain("item-start:item-1");
    expect(events()).not.toContain("item-end:item-1");
    expect(lines.some((line) => line.startsWith("DEADLINE"))).toBe(true);
  });

  it("stops at the deadline during a gate wait instead of sleeping past it", async () => {
    const act = async (request: RunRequest): Promise<void> => {
      await request.wrap("gate", () => request.clock.sleep(2 * 3_600_000).then(() => ({})));
    };
    const result = await runShift(deps({ hours: 1, act }));
    expect(result.reason).toBe("deadline");
    expect(clock.sleeps).toEqual([]);
  });

  it("pauses at a usage limit, waits until the reset time, then continues the same item", async () => {
    const resumeAt = new Date(T0 + 30 * MIN).toISOString();
    let first = true;
    const act = (request: RunRequest): Promise<void> => {
      if (first) {
        first = false;
        return Promise.reject(new UsageLimitPause("Model usage limit reached", resumeAt));
      }
      ledger.verdict({ outcome: "parked", itemId: request.item.id, reason: "gate" });
      return Promise.resolve();
    };
    await runShift(deps({ items: ranked(1), act }));
    expect(ledger.pauses()).toMatchObject([{ itemId: "item-1", resumeAt }]);
    expect(clock.sleeps[0]).toBe(30 * MIN);
    expect(runs.map(({ workflowKey }) => workflowKey).slice(0, 2)).toEqual(["item-1", "item-1"]);
    expect(lines.filter((line) => line.startsWith("PAUSE"))).toHaveLength(1);
  });

  it("without a reset time waits 5, then 10 minutes; and never past the deadline", async () => {
    let pauses = 2;
    const act = (request: RunRequest): Promise<void> => {
      if (pauses > 0) {
        pauses -= 1;
        return Promise.reject(new UsageLimitPause("Model usage limit reached", undefined));
      }
      ledger.verdict({ outcome: "gave-up", itemId: request.item.id, reason: "test" });
      return Promise.resolve();
    };
    await runShift(deps({ items: ranked(1), act }));
    expect(clock.sleeps.slice(0, 2)).toEqual([pauseBackoffMs(1), pauseBackoffMs(2)]);
    expect(pauseBackoffMs(1)).toBe(5 * MIN);
    expect(pauseBackoffMs(2)).toBe(10 * MIN);
    expect(pauseBackoffMs(9)).toBe(60 * MIN);

    rmSync(join(dir, "ledger.jsonl"));
    reopen();
    clock.sleeps.length = 0;
    const late = new Date(clock.now_ + 10 * 3_600_000).toISOString();
    const result = await runShift(deps({ hours: 1, items: ranked(1), act: () => Promise.reject(new UsageLimitPause("limit", late)) }));
    expect(result.reason).toBe("deadline");
    expect(clock.sleeps).toEqual([3_600_000]);
  });

  it("waits out the rest of a pause after a kill during the wait", async () => {
    ledger.night({ event: "start", pid: 1, hours: 6, deadline: new Date(T0 + 6 * 3_600_000).toISOString() });
    ledger.night({ event: "item-start", itemId: "item-1", key: "item-1", attempt: "first" });
    ledger.pause("item-1", "limit", new Date(T0 + 20 * MIN).toISOString());
    reopen();
    await runShift(deps({ items: ranked(1) }));
    expect(clock.sleeps[0]).toBe(20 * MIN);
  });

  it("after 3 infrastructure failures in a row waits 2, then 4 minutes, and tries the same item again", async () => {
    let failures = 4;
    const act = (request: RunRequest): Promise<void> => {
      if (failures > 0) {
        failures -= 1;
        return Promise.reject(new CommandError("git fetch failed: could not resolve host"));
      }
      ledger.verdict({ outcome: "parked", itemId: request.item.id, reason: "gate" });
      return Promise.resolve();
    };
    await runShift(deps({ items: ranked(1), act }));
    expect(clock.sleeps).toEqual([2 * MIN, 4 * MIN]);
    expect(runs.map(({ workflowKey }) => workflowKey).slice(0, 5)).toEqual(["item-1", "item-1", "item-1", "item-1", "item-1"]);
    expect(ledger.nightRecords().filter(({ event }) => event === "infra-failure").map(({ streak }) => streak)).toEqual([1, 2, 3, 4]);
    expect(infraBackoffMs(20)).toBe(30 * MIN);
  });

  it("records a parked action as a parked verdict, which resets the infrastructure count", async () => {
    const { ParkedActionError } = await import("../item/workflow.ts");
    let calls = 0;
    const act = (request: RunRequest): Promise<void> => {
      calls += 1;
      if (request.item.id === "item-1") return Promise.reject(calls === 1 ? new CommandError("gh failed") : new ParkedActionError("push is parked: keeper/item-1 has an unexpected commit"));
      ledger.verdict({ outcome: "gave-up", itemId: request.item.id, reason: "test" });
      return Promise.resolve();
    };
    await runShift(deps({ items: ranked(2), act }));
    expect(ledger.verdictFor("item-1")).toMatchObject({ outcome: "parked", reason: "push is parked: keeper/item-1 has an unexpected commit" });
    expect(ledger.nightRecords().find(({ event, key }) => event === "item-end" && key === "item-1")).toMatchObject({ outcome: "parked" });
  });

  it("records chaos kills once each as crashes, or a reclaimed lock when there is none", async () => {
    await runShift(deps({ items: [] }));
    reopen();
    const kill = { at: new Date(T0 + MIN).toISOString(), step: "write", item: "item-1", pid: 77 };
    await runShift(deps({ items: [], chaosKills: () => [kill], recovery: { reclaimedFrom: 77, ledgerLines: 0, stopped: [], reconciled: [] } }));
    reopen();
    await runShift(deps({ items: [], chaosKills: () => [kill], recovery: { reclaimedFrom: 78, ledgerLines: 0, stopped: [], reconciled: [] } }));
    const crashes = ledger.nightRecords().filter(({ event }) => event === "crash");
    expect(crashes).toMatchObject([
      { source: "chaos", killedAt: kill.at, step: "write", itemId: "item-1", pid: 77 },
      { source: "lock", pid: 78 },
    ]);
  });

  it("logs which finished steps a resumed item skipped", async () => {
    const act = async (request: RunRequest): Promise<void> => {
      for (const name of STEP_NAMES.slice(3)) await request.wrap(name, () => Promise.resolve({}));
      ledger.verdict({ outcome: "gave-up", itemId: request.item.id, reason: "test" });
    };
    await runShift(deps({ items: ranked(1), act }));
    expect(lines).toContain("RESUME write item-1 RESUME skipped finished steps select, investigate, verify for item-1");
  });

  it("measures before once per night and after at the end", async () => {
    await runShift(deps({ items: ranked(1) }));
    reopen();
    await runShift(deps({ items: ranked(1) }));
    const measures = ledger.nightRecords().filter(({ event }) => event === "measure").map(({ phase }) => phase);
    expect(measures).toEqual(["before", "after"]);
  });

  it("gives up an item on an error that is no infrastructure failure", async () => {
    await runShift(deps({ items: ranked(1), act: () => Promise.reject(new DeadlineReached("x")) }));
    expect(ledger.verdictFor("item-1")).toBeUndefined();
    reopen();
    await runShift(deps({ items: ranked(1), act: () => Promise.reject(new Error("The Historian's dossier is not valid")) }));
    expect(ledger.verdictFor("item-1")).toMatchObject({ outcome: "gave-up" });
  });
});
