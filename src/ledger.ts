import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { actionId, actionNameSchema, parseDetail, parseResult, type ActionDetail, type ActionName, type ActionResult } from "./actions.ts";
import { JsonlLog, readLog } from "./jsonl-log.ts";
import type { Redact } from "./redact.ts";
import { itemIdSchema, verdictSchema, type Verdict } from "./schemas.ts";

const at = z.iso.datetime();
const id = z.string().min(1);

export const NIGHT_EVENTS = ["start", "resume", "stop", "crash", "skip", "infra-failure", "item-start", "item-end", "measure", "cost"] as const;
/** How an item is worked on: the first time, a retry of the gate and merge only, or one new attempt. */
export const ATTEMPTS = ["first", "retry-gate", "retry-new"] as const;
/** The workflow key: the item id, `<id>-retry` for a new attempt, or `<id>#retry` for the gate only. */
export const workflowKeySchema = z.string().max(70).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*(?:#retry)?$/, "must be an item id, optionally with #retry");
export const testCountsSchema = z.strictObject({ passes: z.int().nonnegative(), failures: z.int().nonnegative(), pending: z.int().nonnegative() });
export type TestCounts = z.infer<typeof testCountsSchema>;

/** Which fields each night event must carry. Every other field is optional for every event. */
const REQUIRED: { readonly [E in (typeof NIGHT_EVENTS)[number]]: readonly string[] } = {
  start: ["pid", "hours", "deadline"],
  resume: ["pid"],
  stop: ["reason"],
  crash: ["source"],
  skip: ["itemId", "reason"],
  "infra-failure": ["itemId", "reason", "streak"],
  "item-start": ["itemId", "key", "attempt"],
  "item-end": ["itemId", "key", "attempt", "durationMs", "outcome"],
  measure: ["phase", "commit", "tests"],
  cost: ["usd", "provider"],
};

/** What the night itself did: starts, resumes, crashes, items, measures. Never an outside action. */
const nightRecordSchema = z
  .strictObject({
    type: z.literal("night"),
    at,
    event: z.enum(NIGHT_EVENTS),
    pid: z.int().positive().optional(),
    hours: z.number().positive().optional(),
    maxItems: z.int().positive().optional(),
    /** Set once, by the first start: a resume never moves it. */
    deadline: at.optional(),
    reason: z.string().min(1).optional(),
    itemId: itemIdSchema.optional(),
    key: workflowKeySchema.optional(),
    attempt: z.enum(ATTEMPTS).optional(),
    durationMs: z.int().nonnegative().optional(),
    outcome: z.enum(["merged", "parked", "gave-up"]).optional(),
    /** A crash: how it was found. `chaos` comes from the chaos script's kill log. */
    source: z.enum(["lock", "chaos"]).optional(),
    /** A chaos kill's own time, which identifies it in chaos.jsonl. */
    killedAt: at.optional(),
    step: z.string().min(1).optional(),
    streak: z.int().positive().optional(),
    phase: z.enum(["before", "after"]).optional(),
    commit: z.string().regex(/^[0-9a-f]{40}$/).optional(),
    tests: testCountsSchema.optional(),
    usd: z.number().nonnegative().optional(),
    provider: z.string().min(1).optional(),
  })
  .superRefine((record, context) => {
    for (const field of REQUIRED[record.event]) {
      if ((record as Record<string, unknown>)[field] === undefined) context.addIssue({ code: "custom", message: `a ${record.event} record needs ${field}`, path: [field] });
    }
  });

export const ledgerRecordSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("intent"), at, id, itemId: itemIdSchema, action: actionNameSchema, detail: z.json() }),
  /** `observed` means a restart found the action had already happened. */
  z.strictObject({ type: z.literal("done"), at, id, how: z.enum(["acted", "observed"]), result: z.json() }),
  z.strictObject({ type: z.literal("parked"), at, id, reason: z.string().min(1) }),
  z.strictObject({ type: z.literal("verdict"), at, verdict: verdictSchema }),
  /** A model usage limit: not a failure. The item waits, then continues the same session. */
  z.strictObject({ type: z.literal("pause"), at, itemId: itemIdSchema, reason: z.string().min(1), resumeAt: at.optional() }),
  nightRecordSchema,
]);
export type LedgerRecord = z.infer<typeof ledgerRecordSchema>;
export type NightRecord = z.infer<typeof nightRecordSchema>;
export type NightEvent = NightRecord["event"];

export interface LedgerAction {
  readonly id: string;
  readonly itemId: string;
  readonly action: ActionName;
  readonly detail: unknown;
  readonly result?: unknown;
  /** Why the crew last refused to go on with it. */
  readonly parked?: string;
}

export const readLedger = (path: string): readonly LedgerRecord[] => readLog(path, ledgerRecordSchema);

/** The only record of what the crew did to the outside world. Append-only, and flushed before the crew goes on. */
export class Ledger {
  readonly recoveredLines: number;
  readonly #log: JsonlLog<LedgerRecord>;
  readonly #actions = new Map<string, LedgerAction>();
  readonly #verdicts = new Map<string, Verdict>();
  readonly #night: NightRecord[] = [];
  readonly #pauses: Extract<LedgerRecord, { type: "pause" }>[] = [];

  constructor(path: string, redact: Redact) {
    mkdirSync(dirname(path), { recursive: true });
    this.#log = new JsonlLog(path, ledgerRecordSchema, redact);
    this.recoveredLines = this.#log.recoveredLines;
    for (const record of this.#log.initialRecords) this.#apply(record);
  }

  /** Refuses a record that contradicts the ones before it, both when reading and before writing. */
  #apply(record: LedgerRecord): void {
    if (record.type === "pause") {
      this.#pauses.push(record);
      return;
    }
    if (record.type === "night") {
      this.#night.push(record);
      return;
    }
    if (record.type === "verdict") {
      const { itemId } = record.verdict;
      if (this.#verdicts.get(itemId)?.outcome === "merged") throw new Error(`Ledger: ${itemId} already has a merged verdict`);
      this.#verdicts.set(itemId, record.verdict);
      return;
    }
    const known = this.#actions.get(record.id);
    if (record.type === "intent") {
      if (known !== undefined) throw new Error(`Ledger: second intent for ${record.id}`);
      const { itemId, action, detail } = record;
      parseDetail(action, detail);
      this.#actions.set(record.id, { id: record.id, itemId, action, detail });
      return;
    }
    if (known === undefined) throw new Error(`Ledger: ${record.type} without intent for ${record.id}`);
    if (known.result !== undefined) throw new Error(`Ledger: ${record.type} after done for ${record.id}`);
    this.#actions.set(
      record.id,
      record.type === "done" ? { ...known, result: parseResult(known.action, record.result) } : { ...known, parked: record.reason },
    );
  }

  #append(record: LedgerRecord): void {
    this.#log.append(record, (stored) => {
      this.#apply(stored);
    });
  }

  intent<N extends ActionName>(itemId: string, action: N, detail: ActionDetail<N>): void {
    this.#append({ type: "intent", at: now(), id: actionId(itemId, action, detail), itemId, action, detail: detail as z.infer<ReturnType<typeof z.json>> });
  }

  done<N extends ActionName>(id: string, result: ActionResult<N>, how: "acted" | "observed"): void {
    this.#append({ type: "done", at: now(), id, how, result: result as z.infer<ReturnType<typeof z.json>> });
  }

  parked(id: string, reason: string): void {
    if (this.#actions.get(id)?.parked === this.normalize(reason)) return;
    this.#append({ type: "parked", at: now(), id, reason });
  }

  verdict(verdict: Verdict): void {
    this.#append({ type: "verdict", at: now(), verdict });
  }

  pause(itemId: string, reason: string, resumeAt?: string): void {
    this.#append({ type: "pause", at: now(), itemId, reason, ...(resumeAt === undefined ? {} : { resumeAt }) });
  }

  /** Records what the night did. It never touches the action or verdict rules. */
  night(record: Omit<NightRecord, "type" | "at">): NightRecord {
    const full = { type: "night", at: now(), ...record } as NightRecord;
    this.#append(full);
    return this.#night.at(-1) ?? full;
  }

  nightRecords(): readonly NightRecord[] {
    return this.#night;
  }

  pauses(): readonly Extract<LedgerRecord, { type: "pause" }>[] {
    return this.#pauses;
  }

  /** Every verdict, the latest per item. */
  verdicts(): readonly Verdict[] {
    return [...this.#verdicts.values()];
  }

  normalize(value: unknown): unknown {
    return this.#log.normalize(value);
  }

  action(id: string): LedgerAction | undefined {
    return this.#actions.get(id);
  }

  /** Every intent without done: the crew does not know yet whether it happened. */
  openActions(): readonly LedgerAction[] {
    return [...this.#actions.values()].filter(({ result }) => result === undefined);
  }

  verdictFor(itemId: string): Verdict | undefined {
    return this.#verdicts.get(itemId);
  }
}

const now = (): string => new Date().toISOString();
