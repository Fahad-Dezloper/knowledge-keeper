/**
 * Rule: a reason stands only if its exact words appear in the source it names. Only whitespace is
 * normalised; case, punctuation and every other character must match. A reason that fails becomes a
 * question for the author. What the source text says never changes this decision: it is only searched.
 */
import type { Source } from "./evidence/sources.ts";
import { dossierSchema, verifiedDossierSchema, type Dossier, type Reason, type VerifiedDossier } from "./schemas.ts";

/** Runs of whitespace, including newlines and other Unicode spaces, become one space; the ends are trimmed. */
export const normaliseWhitespace = (text: string): string => text.replace(/\s+/gu, " ").trim();

/** A shorter quote, such as "Fix typo" or "it works", appears almost anywhere and proves nothing. */
export const MIN_QUOTE_WORDS = 4;
export const MIN_QUOTE_CHARACTERS = 20;

/** Why a quote is too short to support a reason, or undefined if it is long enough. Counted after normalising whitespace. */
export function tooShort(quote: string): string | undefined {
  const text = normaliseWhitespace(quote);
  if (text === "") return "the quote is blank";
  const words = text.split(" ").length;
  const characters = Array.from(new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)).length;
  if (words < MIN_QUOTE_WORDS || characters < MIN_QUOTE_CHARACTERS) {
    return `the quote is too short to prove anything (it needs at least ${String(MIN_QUOTE_WORDS)} words and ${String(MIN_QUOTE_CHARACTERS)} characters)`;
  }
  return undefined;
}

const describe = (reason: Reason): string => (reason.kind === "commit" ? `commit ${reason.id.slice(0, 12)}` : `${reason.kind === "pr" ? "pull request" : "issue"} #${reason.id}`);

/** Why a reason fails, or undefined if its quote is in the named source. */
export function checkReason(reason: Reason, sources: readonly Source[]): string | undefined {
  const short = tooShort(reason.quote);
  if (short !== undefined) return short;
  const source = sources.find((candidate) => candidate.kind === reason.kind && candidate.id === reason.id.toLowerCase());
  if (source === undefined) return `${describe(reason)} was not among the collected sources`;
  const quote = normaliseWhitespace(reason.quote);
  const found = source.parts.some(({ text }) => normaliseWhitespace(text).includes(quote));
  return found ? undefined : `the quote does not appear in ${describe(reason)}`;
}

export function checkQuotes(input: Dossier, sources: readonly Source[]): VerifiedDossier {
  const dossier = dossierSchema.parse(input);
  const rejected: VerifiedDossier["rejected"] = [];
  const questions = [...dossier.questions];
  const behaviours = dossier.behaviours.map((behaviour) => {
    const kept: Reason[] = [];
    for (const reason of behaviour.reasons) {
      const why = checkReason(reason, sources);
      if (why === undefined) {
        kept.push(reason);
        continue;
      }
      rejected.push({ behaviourId: behaviour.id, reason, why });
      questions.push({
        behaviourId: behaviour.id,
        text: `Why does it behave like this: "${behaviour.statement}"? A reason was offered, but ${why}.`,
      });
    }
    return { ...behaviour, reasons: kept };
  });
  return verifiedDossierSchema.parse({ ...dossier, behaviours, questions, rejected });
}
