/**
 * Code checks every line of the letter against the facts. A line goes if it has no evidence link, or a
 * number, pull request, commit or link that the facts do not hold, or names any author of the target.
 */
import type { LetterFacts } from "./facts.ts";

export const SECTIONS = {
  safe: "## Safe now",
  needsYou: "## Needs you",
  questions: "## Questions for the main author",
  looksWrong: "## Looks wrong",
  failed: "## Failed, crashes and resumes",
  numbers: "## Before and after",
  cost: "## Cost",
  details: "## Details",
} as const;
export const SUMMARY_PREFIX = "**Summary:**";

export interface Checked {
  readonly markdown: string;
  readonly removed: number;
  /** Why each removed line went, without the line itself. */
  readonly reasons: readonly string[];
}

/** Lines that carry no claim: headings, blank lines and the fold markers. */
const isStructure = (line: string): boolean => {
  const text = line.trim();
  return text === "" || text.startsWith("#") || /^<\/?(details|summary)>/.test(text) || /^-{3,}$/.test(text);
};

const LINK = /\]\(([^)\s]+)\)/g;
const BARE_URL = /https?:\/\/[^\s)>\]]+/g;
const SHA = /\b[0-9a-f]{7,40}\b/g;

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function whyRemoved(line: string, facts: LetterFacts, authors: readonly string[]): string | undefined {
  const links = [...line.matchAll(LINK)].map((match) => match[1] ?? "");
  if (links.length === 0) return "no evidence link";
  const allowedLinks = new Set(facts.links);
  if (links.some((link) => !allowedLinks.has(link))) return "a link that is not in the facts";
  const withoutTargets = line.replace(LINK, "]()");
  if ([...withoutTargets.matchAll(BARE_URL)].length > 0) return "a URL that is not an evidence link";
  for (const author of authors) {
    const name = author.trim();
    if (name.length < 3) continue;
    const pattern = name.includes("@") ? new RegExp(escape(name), "i") : new RegExp(`(^|[^\\p{L}\\p{N}])${escape(name)}($|[^\\p{L}\\p{N}])`, "iu");
    if (pattern.test(withoutTargets)) return "names a person";
  }
  for (const match of withoutTargets.matchAll(/(?:#|\bPR\s*#?|pull request\s*#?)(\d+)/gi)) {
    if (!facts.pullRequests.includes(Number(match[1]))) return "a pull request that is not in the facts";
  }
  let rest = withoutTargets;
  for (const match of withoutTargets.matchAll(SHA)) {
    const token = match[0];
    // A known commit, even one written only in digits, is never read as a number.
    if (facts.shas.some((sha) => sha.startsWith(token))) {
      rest = rest.replace(token, " ");
      continue;
    }
    if (/\d/.test(token) && /[a-f]/.test(token)) return "a commit that is not in the facts";
  }
  const numbers = new Set(facts.numbers);
  for (const match of rest.matchAll(/\d+(?:\.\d+)?/g)) {
    if (!numbers.has(match[0])) return "a number that is not in the facts";
  }
  return undefined;
}

/**
 * A line under the questions heading must cite a ledger fact: it names an item whose investigation asked a
 * question, and links that question's evidence, the ledger line of that item's investigate step. With no
 * questions in the facts, the section may only say so: any line asking something goes.
 */
export function whyQuestionRemoved(line: string, facts: LetterFacts): string | undefined {
  const links = new Set([...line.matchAll(LINK)].map((match) => match[1] ?? ""));
  const asked = facts.items.filter(({ questions }) => questions.length > 0);
  if (asked.length === 0) return line.includes("?") ? "a question that no ledger fact supports" : undefined;
  const cited = asked.some((item) => line.includes(item.itemId) && item.questions.some(({ evidence }) => links.has(evidence.link)));
  return cited ? undefined : "a question that cites no item and step from the ledger";
}

export function verifyLetter(markdown: string, facts: LetterFacts, authors: readonly string[]): Checked {
  const reasons: string[] = [];
  let section = "";
  const kept = markdown.split("\n").filter((line) => {
    if (line.trim().startsWith("## ")) section = line.trim();
    if (isStructure(line)) {
      // A heading can still name someone.
      if (line.trim().startsWith("#")) {
        const named = authors.some((author) => author.trim().length >= 3 && line.toLowerCase().includes(author.trim().toLowerCase()));
        if (named) {
          reasons.push("names a person");
          return false;
        }
      }
      return true;
    }
    const why = whyRemoved(line, facts, authors) ?? (section === SECTIONS.questions ? whyQuestionRemoved(line, facts) : undefined);
    if (why !== undefined) reasons.push(why);
    return why === undefined;
  });
  return { markdown: kept.join("\n"), removed: reasons.length, reasons };
}

/** The sections the letter must keep, in order. Cost only when the facts hold a measured cost. */
export function requiredSections(facts: LetterFacts): string[] {
  return [SECTIONS.safe, SECTIONS.needsYou, SECTIONS.questions, SECTIONS.looksWrong, SECTIONS.failed, SECTIONS.numbers, ...(facts.cost === undefined ? [] : [SECTIONS.cost])];
}

/** What a checked letter lost that it must have: the summary line or a section heading. */
export function missingParts(markdown: string, facts: LetterFacts): string[] {
  const lines = markdown.split("\n").map((line) => line.trim());
  const missing = requiredSections(facts).filter((heading) => !lines.includes(heading));
  if (!lines.some((line) => line.startsWith(SUMMARY_PREFIX))) missing.unshift("summary");
  let at = -1;
  for (const heading of requiredSections(facts)) {
    const index = lines.indexOf(heading);
    if (index < 0) continue;
    if (index < at) missing.push(`${heading} out of order`);
    at = index;
  }
  const sectionText = (heading: string): string | undefined => {
    const start = lines.indexOf(heading);
    if (start < 0) return undefined;
    const after = lines.slice(start + 1);
    const end = after.findIndex((line) => line.startsWith("## "));
    return (end < 0 ? after : after.slice(0, end)).join("\n");
  };
  // Every parked item, and every item still running when the night stopped, must show under Needs you.
  const needsYou = sectionText(SECTIONS.needsYou);
  if (needsYou !== undefined) {
    const keys = [...facts.items.filter(({ outcome }) => outcome === "parked").map(({ itemId }) => itemId), ...facts.unfinished.map(({ key }) => key)];
    for (const key of keys) if (!needsYou.includes(key)) missing.push(`${key} under ${SECTIONS.needsYou}`);
  }
  // Rule 7: behaviour that looks wrong is never locked in silently, so a letter that drops it is refused.
  const looksWrong = sectionText(SECTIONS.looksWrong);
  if (looksWrong !== undefined) {
    for (const { itemId } of facts.items.filter((item) => item.looksWrong.length > 0)) if (!looksWrong.includes(itemId)) missing.push(`${itemId} under ${SECTIONS.looksWrong}`);
  }
  // Every item whose investigation asked the author something must keep its questions.
  const questions = sectionText(SECTIONS.questions);
  if (questions !== undefined) {
    for (const { itemId } of facts.items.filter((item) => item.questions.length > 0)) if (!questions.includes(itemId)) missing.push(`${itemId} under ${SECTIONS.questions}`);
  }
  return missing;
}
