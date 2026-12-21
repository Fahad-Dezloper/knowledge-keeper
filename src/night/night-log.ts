/**
 * night.log: one line per event a judge can skim, `ISO-time LEVEL step item message`, with `-` for an empty
 * field. Append-only and flushed per line, and every line goes through the redactor first.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFlushed } from "../files.ts";
import type { NightRecord } from "../ledger.ts";
import type { Redact } from "../redact.ts";
import type { Verdict } from "../schemas.ts";
import type { Level, Progress, ShiftLog } from "./shift.ts";

export type LogLevel = Level | "HEARTBEAT" | "SUMMARY" | "CHAOS" | "LETTER";

export const HEARTBEAT_MS = 4 * 60_000;

const field = (value: string | undefined): string => {
  const text = (value ?? "").replace(/\s+/g, "_");
  return text === "" ? "-" : text;
};

export function formatLine(at: Date, level: LogLevel, step: string | undefined, item: string | undefined, message: string): string {
  return `${at.toISOString()} ${level} ${field(step)} ${field(item)} ${message.replace(/\s+/g, " ").trim() || "-"}`;
}

export class NightLog implements ShiftLog {
  readonly path: string;
  readonly #redact: Redact;
  readonly #now: () => Date;
  readonly #echo: (line: string) => void;

  constructor(path: string, redact: Redact, options: { readonly now?: () => Date; readonly echo?: (line: string) => void } = {}) {
    this.path = path;
    this.#redact = redact;
    this.#now = options.now ?? (() => new Date());
    this.#echo = options.echo ?? ((line) => {
      console.log(line);
    });
    mkdirSync(dirname(path), { recursive: true });
    // A kill in the middle of a line leaves it cut: the next line starts on its own.
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8");
      if (text !== "" && !text.endsWith("\n")) writeFlushed(path, "\n", "a");
    }
  }

  line(level: LogLevel, step: string | undefined, item: string | undefined, message: string): void {
    const text = this.#redact(formatLine(this.#now(), level, step, item, message));
    writeFlushed(this.path, `${text}\n`, "a");
    this.#echo(text);
  }

  /** A HEARTBEAT line every 4 minutes with the current step, item and time since the night began. */
  startHeartbeat(current: () => Progress | undefined, startedAt: number, everyMs: number = HEARTBEAT_MS): () => void {
    const timer = setInterval(() => {
      const now = this.#now().getTime();
      const state = current();
      const inStep = state === undefined ? "between items" : `in ${state.step} for ${minutes(now - Date.parse(state.since))}`;
      this.line("HEARTBEAT", state?.step, state?.item, `alive; ${minutes(now - startedAt)} into the night; ${inStep}`);
    }, everyMs);
    timer.unref();
    return () => {
      clearInterval(timer);
    };
  }
}

const minutes = (ms: number): string => {
  const total = Math.max(0, Math.round(ms / 1_000));
  const h = Math.floor(total / 3_600);
  const m = Math.floor((total % 3_600) / 60);
  const s = total % 60;
  return h > 0 ? `${String(h)}h${String(m).padStart(2, "0")}m` : `${String(m)}m${String(s).padStart(2, "0")}s`;
};

export function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** The summary block's lines: counts, wall time, the median and each item's time. Measured numbers only. */
export function summaryLines(records: readonly NightRecord[], verdicts: readonly Verdict[], pauses: number, now: number): string[] {
  const count = (outcome: Verdict["outcome"]): number => verdicts.filter((verdict) => verdict.outcome === outcome).length;
  const crashes = records.filter(({ event }) => event === "crash").length;
  const start = records.find(({ event }) => event === "start");
  const ends = records.filter(({ event }) => event === "item-end");
  const durations = ends.flatMap(({ durationMs }) => (durationMs === undefined ? [] : [durationMs]));
  const mid = median(durations);
  const lines = [
    `items merged ${String(count("merged"))}, parked ${String(count("parked"))}, gave up ${String(count("gave-up"))}`,
    `kills survived ${String(crashes)}, pauses ${String(pauses)}`,
    start === undefined ? "wall time not known" : `wall time ${minutes(now - Date.parse(start.at))} (started ${start.at})`,
    mid === undefined ? "no item finished, so no time per item" : `median time per item ${minutes(mid)} over ${String(durations.length)} items`,
    ...ends.map(({ key, outcome, durationMs }) => `item ${key ?? "?"}: ${outcome ?? "?"} in ${durationMs === undefined ? "?" : minutes(durationMs)}`),
  ];
  return lines;
}
