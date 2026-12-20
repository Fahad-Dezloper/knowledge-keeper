import { join } from "node:path";
import { appendJsonLine, readJsonLines } from "./jsonl.ts";

/** One line per thing a step did. Counting these lines shows which steps ran again. */
export interface Effect {
  readonly step: string;
  readonly event: "started" | "finished";
  readonly pid: number;
  readonly at: string;
}

const effectsPath = (dir: string): string => join(dir, "effects.jsonl");

export function recordEffect(dir: string, step: string, event: Effect["event"]): void {
  appendJsonLine(effectsPath(dir), { step, event, pid: process.pid, at: new Date().toISOString() } satisfies Effect);
}

export const readEffects = (dir: string): Effect[] => readJsonLines(effectsPath(dir)) as Effect[];

export const countEffects = (effects: readonly Effect[], step: string, event: Effect["event"]): number =>
  effects.filter((effect) => effect.step === step && effect.event === event).length;
