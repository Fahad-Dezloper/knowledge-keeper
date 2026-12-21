/** Scripted Historian and Skeptic: no key, no network. Each records what it was shown. */
import type { ScriptedTurn } from "@future-agi/omega-core/testing";
import { scriptedModel, type ScriptedModel } from "@future-agi/omega-core/testing";
import type { Dossier } from "../schemas.ts";
import type { SkepticVerdicts } from "../crew/skeptic.ts";

export interface ScriptedCrew {
  readonly historian: ScriptedModel;
  readonly skeptic: ScriptedModel;
}

/** The Historian answers with `dossier` and hands off; the Skeptic answers with each of `skepticTurns` in order. */
export function scriptedCrew(dossier: Dossier | string, skepticTurns: readonly (SkepticVerdicts | ScriptedTurn)[], options: { readonly handOff?: boolean } = {}): ScriptedCrew {
  const content = typeof dossier === "string" ? dossier : JSON.stringify(dossier);
  const handOff = options.handOff ?? true;
  return {
    historian: scriptedModel({
      id: "scripted-historian",
      turns: [handOff ? { content, toolCalls: [{ id: "handoff-1", name: "omega_handoff", arguments: { agent: "skeptic", reason: "Try to reject each reason." } }] } : content],
    }),
    skeptic: scriptedModel({
      id: "scripted-skeptic",
      turns: skepticTurns.map((turn) => (typeof turn === "object" && !(turn instanceof Error) && "verdicts" in turn ? JSON.stringify(turn) : turn)),
    }),
  };
}
