/**
 * The Skeptic tries to reject each of the Historian's reasons. It can only take reasons away: a reason it
 * keeps must still pass the quote checker, which has the final word.
 */
import { agent, type OmegaAgent } from "@future-agi/omega-core";
import { z } from "zod";
import type { Source } from "../evidence/sources.ts";
import { checkQuotes } from "../quote-check.ts";
import { itemIdSchema, type Dossier, type VerifiedDossier } from "../schemas.ts";
import { RESPECT_RULE, UNTRUSTED_RULE } from "./packet.ts";

export const SKEPTIC_ID = "skeptic";

export const skepticVerdictsSchema = z.strictObject({
  verdicts: z.array(
    z.strictObject({
      behaviourId: itemIdSchema,
      /** The reason's place in that behaviour's list, from 0. */
      reasonIndex: z.int().nonnegative(),
      keep: z.boolean(),
      why: z.string().min(1).max(500),
    }),
  ),
});
export type SkepticVerdicts = z.infer<typeof skepticVerdictsSchema>;

export const SKEPTIC_INSTRUCTIONS = [
  "You are the Skeptic of a crew that recovers why old code works the way it does.",
  "The Historian's last message holds a dossier as JSON: behaviours, each with reasons that quote a source.",
  "Try to reject every reason. Reject it when the quote is not word for word in the source it names, when it is in another source, or when it does not really explain why the code behaves that way.",
  "Keep a reason only when the quote is in the named source and supports the behaviour.",
  "Give one verdict for every reason, with the behaviour's id, the reason's index in its list (from 0), keep, and a short why.",
  UNTRUSTED_RULE,
  RESPECT_RULE,
].join("\n");

export function createSkeptic(model: string): OmegaAgent {
  return agent({ id: SKEPTIC_ID, name: "Skeptic", instructions: SKEPTIC_INSTRUCTIONS, model, tools: [], output: skepticVerdictsSchema });
}

const question = (statement: string, why: string): string => `Why does it behave like this: "${statement}"? ${why}`;

/**
 * The VerifiedDossier: reasons the Skeptic rejected become questions, then the quote checker judges the
 * rest. A reason without a verdict was not rejected, so the checker alone decides it.
 */
export function applyVerdicts(dossier: Dossier, { verdicts }: SkepticVerdicts, sources: readonly Source[]): VerifiedDossier {
  const rejected: VerifiedDossier["rejected"] = [];
  const questions = [...dossier.questions];
  const behaviours = dossier.behaviours.map((behaviour) => {
    const reasons = behaviour.reasons.filter((reason, index) => {
      const verdict = verdicts.find((candidate) => candidate.behaviourId === behaviour.id && candidate.reasonIndex === index);
      if (verdict === undefined || verdict.keep) return true;
      rejected.push({ behaviourId: behaviour.id, reason, why: `the Skeptic rejected it: ${verdict.why}` });
      questions.push({ behaviourId: behaviour.id, text: question(behaviour.statement, `A reason was offered, but the Skeptic rejected it: ${verdict.why}`) });
      return false;
    });
    if (behaviour.reasons.length === 0 && !questions.some(({ behaviourId }) => behaviourId === behaviour.id)) {
      questions.push({ behaviourId: behaviour.id, text: question(behaviour.statement, "No source explains it.") });
    }
    return { ...behaviour, reasons };
  });
  const checked = checkQuotes({ ...dossier, behaviours, questions }, sources);
  return { ...checked, rejected: [...rejected, ...checked.rejected] };
}
