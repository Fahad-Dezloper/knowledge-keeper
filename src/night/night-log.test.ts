import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NightRecord } from "../ledger.ts";
import { createRedactor } from "../redact.ts";
import { formatLine, median, NightLog, summaryLines } from "./night-log.ts";

const LINE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z [A-Z]+ \S+ \S+ .+$/;

describe("night.log", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kk-log-"));
    path = join(dir, "n", "night.log");
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });
  const lines = (): string[] => readFileSync(path, "utf8").split("\n").slice(0, -1);

  it("writes ISO-time LEVEL step item message, with - for an empty field, on one line", () => {
    expect(formatLine(new Date("2026-12-22T01:02:03.004Z"), "STEP", "write", "core-append", "done in 12.0 s")).toBe("2026-12-22T01:02:03.004Z STEP write core-append done in 12.0 s");
    expect(formatLine(new Date("2026-12-22T01:02:03.004Z"), "INFO", undefined, "", "two\nlines")).toBe("2026-12-22T01:02:03.004Z INFO - - two lines");
    const log = new NightLog(path, createRedactor([]), { echo: () => undefined });
    log.line("START", undefined, undefined, "night started");
    log.line("PAUSE", "write", "core-append", "usage limit");
    expect(lines()).toHaveLength(2);
    for (const line of lines()) expect(line).toMatch(LINE);
  });

  it("only appends, starts a new line after a cut one, and hides secrets", () => {
    new NightLog(path, createRedactor([]), { echo: () => undefined }).line("INFO", undefined, undefined, "first");
    appendFileSync(path, "2026-12-22T01:00:00.000Z INFO - - cut sho");
    const before = readFileSync(path, "utf8");
    const log = new NightLog(path, createRedactor(["planted-secret-1"]), { echo: () => undefined });
    log.line("INFRA", undefined, "x", "gh failed with planted-secret-1 and ghp_abcdefghijklmnopqrstuvwxyz012345");
    const after = readFileSync(path, "utf8");
    expect(after.startsWith(before)).toBe(true);
    expect(lines().at(-1)).toMatch(LINE);
    expect(after).not.toMatch(/planted-secret-1|ghp_/);
  });

  it("writes a HEARTBEAT every 4 minutes with the current step, item and elapsed time", () => {
    vi.useFakeTimers({ now: new Date("2026-12-22T00:00:00.000Z") });
    const log = new NightLog(path, createRedactor([]), { echo: () => undefined });
    const holder: { state?: { step: "write"; item: string; pid: number; since: string } } = {};
    const stop = log.startHeartbeat(() => holder.state, Date.now());
    vi.advanceTimersByTime(3 * 60_000);
    expect(() => lines()).toThrow();
    holder.state = { step: "write", item: "core-append", pid: 1, since: new Date(Date.now()).toISOString() };
    vi.advanceTimersByTime(60_000);
    vi.advanceTimersByTime(4 * 60_000);
    stop();
    vi.advanceTimersByTime(20 * 60_000);
    expect(lines()).toHaveLength(2);
    expect(lines()[0]).toBe("2026-12-22T00:04:00.000Z HEARTBEAT write core-append alive; 4m00s into the night; in write for 1m00s");
    expect(lines()[1]).toContain("8m00s into the night");
  });

  it("sums up merged, parked, gave up, kills, pauses, wall time, and the median and each item's time", () => {
    const at = "2026-12-22T00:00:00.000Z";
    const records: NightRecord[] = [
      { type: "night", at, event: "start", pid: 1, hours: 6, deadline: "2026-12-22T06:00:00.000Z" },
      { type: "night", at, event: "crash", source: "chaos" },
      { type: "night", at, event: "item-end", itemId: "a", key: "a", attempt: "first", durationMs: 600_000, outcome: "merged" },
      { type: "night", at, event: "item-end", itemId: "b", key: "b", attempt: "first", durationMs: 1_200_000, outcome: "parked" },
      { type: "night", at, event: "item-end", itemId: "c", key: "c", attempt: "first", durationMs: 1_800_000, outcome: "gave-up" },
    ];
    const verdicts = [
      { outcome: "parked" as const, itemId: "b", reason: "x" },
      { outcome: "gave-up" as const, itemId: "c", reason: "y" },
    ];
    const summary = summaryLines(records, verdicts, 2, Date.parse("2026-12-22T01:30:00.000Z"));
    expect(summary).toEqual([
      "items merged 0, parked 1, gave up 1",
      "kills survived 1, pauses 2",
      "wall time 1h30m (started 2026-12-22T00:00:00.000Z)",
      "median time per item 20m00s over 3 items",
      "item a: merged in 10m00s",
      "item b: parked in 20m00s",
      "item c: gave-up in 30m00s",
    ]);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeUndefined();
  });
});
