import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { actionId, actionNameSchema, parseDetail, parseResult, type ActionDetail, type ActionName, type ActionResult } from "./actions.ts";
import { JsonlLog, readLog } from "./jsonl-log.ts";
import type { Redact } from "./redact.ts";
import { itemIdSchema, verdictSchema, type Verdict } from "./schemas.ts";

const at = z.iso.datetime();
const id = z.string().min(1);

export const ledgerRecordSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("intent"), at, id, itemId: itemIdSchema, action: actionNameSchema, detail: z.json() }),
  /** `observed` means a restart found the action had already happened. */
  z.strictObject({ type: z.literal("done"), at, id, how: z.enum(["acted", "observed"]), result: z.json() }),
  z.strictObject({ type: z.literal("parked"), at, id, reason: z.string().min(1) }),
  z.strictObject({ type: z.literal("verdict"), at, verdict: verdictSchema }),
  /** A model usage limit: not a failure. The item waits, then continues the same session. */
  z.strictObject({ type: z.literal("pause"), at, itemId: itemIdSchema, reason: z.string().min(1), resumeAt: at.optional() }),
]);
export type LedgerRecord = z.infer<typeof ledgerRecordSchema>;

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

  constructor(path: string, redact: Redact) {
    mkdirSync(dirname(path), { recursive: true });
    this.#log = new JsonlLog(path, ledgerRecordSchema, redact);
    this.recoveredLines = this.#log.recoveredLines;
    for (const record of this.#log.initialRecords) this.#apply(record);
  }

  /** Refuses a record that contradicts the ones before it, both when reading and before writing. */
  #apply(record: LedgerRecord): void {
    if (record.type === "pause") return;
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
