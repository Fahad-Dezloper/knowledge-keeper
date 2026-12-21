import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { writeFlushed } from "./files.ts";
import type { Redact } from "./redact.ts";

/**
 * An append-only JSONL file that survives a kill in the middle of a write.
 *
 * A half-written last line is never deleted. The next open closes it and appends a `recovered`
 * record that says how many broken lines stand directly before it. A broken line anywhere else is
 * damage, and the file is refused.
 */
const recoveredSchema = z.strictObject({
  type: z.literal("recovered"),
  brokenLines: z.int().positive(),
  at: z.iso.datetime(),
});
const RECOVERED_START = '{"type":"recovered","brokenLines":';

export class DamagedLogError extends Error {
  override readonly name = "DamagedLogError";
  constructor(path: string, line: number, why: string) {
    // Never the line itself: it may hold something private.
    super(`${path} is damaged at line ${line}: ${why}`);
  }
}

interface ParsedLog<T> {
  readonly records: readonly T[];
  /** Broken lines at the very end, not yet followed by a `recovered` record. */
  readonly brokenAtEnd: number;
  readonly endsInsideLine: boolean;
}

function parseJson(line: string): { readonly value: unknown } | undefined {
  try {
    return { value: JSON.parse(line) as unknown };
  } catch {
    return undefined;
  }
}

const isHalfRecovered = (line: string): boolean => line.startsWith(RECOVERED_START) || RECOVERED_START.startsWith(line);

export function parseLog<T>(path: string, text: string, schema: z.ZodType<T>): ParsedLog<T> {
  const lines = text.split("\n");
  const endsInsideLine = lines.at(-1) !== "";
  if (!endsInsideLine) lines.pop();
  const records: T[] = [];
  let broken = 0;
  lines.forEach((line, index) => {
    const json = parseJson(line);
    if (json === undefined) {
      // Only a repair that was itself killed can follow a broken line.
      if (broken > 0 && !isHalfRecovered(line)) throw new DamagedLogError(path, index, "not valid JSON");
      broken += 1;
      return;
    }
    const recovered = recoveredSchema.safeParse(json.value);
    if (recovered.success) {
      if (recovered.data.brokenLines !== broken) throw new DamagedLogError(path, index + 1, "a recovery does not match the lines before it");
      broken = 0;
      return;
    }
    if (broken > 0) throw new DamagedLogError(path, index, "not valid JSON");
    const record = schema.safeParse(json.value);
    if (!record.success) throw new DamagedLogError(path, index + 1, "not a known record");
    records.push(record.data);
  });
  return { records, brokenAtEnd: broken, endsInsideLine };
}

/** Reads without repairing. A half-written last line is skipped. */
export const readLog = <T>(path: string, schema: z.ZodType<T>): readonly T[] =>
  existsSync(path) ? parseLog(path, readFileSync(path, "utf8"), schema).records : [];

export class JsonlLog<T> {
  readonly path: string;
  /** How many half-written lines this open had to close. */
  readonly recoveredLines: number;
  readonly initialRecords: readonly T[];
  readonly #schema: z.ZodType<T>;
  readonly #redact: Redact;
  #failed = false;

  constructor(path: string, schema: z.ZodType<T>, redact: Redact) {
    this.path = path;
    this.#schema = schema;
    this.#redact = redact;
    const parsed = existsSync(path)
      ? parseLog(path, readFileSync(path, "utf8"), schema)
      : { records: [], brokenAtEnd: 0, endsInsideLine: false };
    this.initialRecords = parsed.records;
    this.recoveredLines = parsed.brokenAtEnd;
    const close = parsed.endsInsideLine ? "\n" : "";
    const recovered =
      parsed.brokenAtEnd > 0
        ? `${RECOVERED_START}${parsed.brokenAtEnd},"at":${JSON.stringify(new Date().toISOString())}}\n`
        : "";
    if (close + recovered !== "") writeFlushed(path, close + recovered, "a");
  }

  /** The value as the file would hold it: without secrets and without undefined fields. */
  normalize(value: unknown): unknown {
    return JSON.parse(JSON.stringify(this.#redact(value))) as unknown;
  }

  /** Checks the record, writes it and flushes it. `accept` runs on the stored form before anything is written. */
  append(record: T, accept: (stored: T) => void = () => undefined): T {
    if (this.#failed) throw new Error(`${this.path} had a failed write. Open it again to repair it`);
    const stored = this.#schema.parse(this.normalize(record));
    accept(stored);
    try {
      writeFlushed(this.path, `${JSON.stringify(stored)}\n`, "a");
    } catch (error) {
      this.#failed = true;
      throw error;
    }
    return stored;
  }
}
