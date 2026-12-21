/**
 * The letter built by code from the facts alone: the fallback when the model is unavailable, fails, or its
 * checked letter lost a required part. Every claim line ends with an evidence link.
 */
import type { Evidence, ItemFact, LetterFacts } from "./facts.ts";
import { SECTIONS, SUMMARY_PREFIX } from "./verify.ts";

const link = ({ text, link: target }: Evidence): string => `[${text}](${target})`;
const short = (sha: string): string => sha.slice(0, 7);

function pullAndCommit(item: ItemFact): string {
  const parts: string[] = [];
  if (item.pullRequest !== undefined) parts.push(`[PR #${String(item.pullRequest.number)}](${item.pullRequest.url})`);
  if (item.mergeCommit !== undefined) parts.push(`merged as [${short(item.mergeCommit.sha)}](${item.mergeCommit.url})`);
  else if (item.headCommit !== undefined) parts.push(`head [${short(item.headCommit.sha)}](${item.headCommit.url})`);
  return parts.join(", ");
}

export function templateLetter(facts: LetterFacts): string {
  const { counts } = facts;
  const lines: string[] = [`# Knowledge Keeper: ${facts.night}`, ""];
  lines.push(
    `${SUMMARY_PREFIX} ${String(counts.merged)} merged, ${String(counts.parked)} need you, ${String(counts.gaveUp)} gave up, ${String(counts.unfinished)} unfinished; ${String(counts.crashes)} kills survived, ${String(counts.pauses)} pauses. ${link(facts.ledger)}`,
    "",
  );

  lines.push(SECTIONS.safe);
  const merged = facts.items.filter(({ outcome }) => outcome === "merged");
  if (merged.length === 0) lines.push(`- Nothing was merged. ${link(facts.ledger)}`);
  for (const item of merged) {
    const why = item.whyNote === undefined ? "" : `; why-note [${item.whyNote.path}](${item.whyNote.url})`;
    lines.push(`- **${item.label}**: \`${item.itemId}\`, ${String(item.behaviours)} behaviours locked in ${pullAndCommit(item)}${why}. ${link(item.evidence)}`);
  }
  lines.push("", SECTIONS.needsYou);
  const parked = facts.items.filter(({ outcome }) => outcome === "parked");
  if (parked.length === 0 && facts.unfinished.length === 0) lines.push(`- Nothing is waiting for you. ${link(facts.ledger)}`);
  for (const item of facts.unfinished) {
    const pull = item.pullRequest === undefined ? "" : `; [PR #${String(item.pullRequest.number)}](${item.pullRequest.url}) is open`;
    lines.push(`- **Unfinished**: \`${item.key}\` was still running when the night stopped${facts.stopReason === undefined ? "" : ` (${facts.stopReason})`}${pull}. The same command continues it from its checkpoint. ${link(item.evidence)}`);
  }
  for (const item of parked) {
    const where = pullAndCommit(item);
    lines.push(`- **Needs you**: \`${item.itemId}\`: ${item.reason ?? "parked"}${where === "" ? "" : `; ${where}`}. ${link(item.evidence)}`);
  }

  lines.push("", SECTIONS.questions);
  const questions = facts.items.flatMap((item) => item.questions.map((question) => ({ item, question }))).sort((a, b) => Number(b.question.looksWrong) - Number(a.question.looksWrong));
  if (questions.length === 0) lines.push(`- No questions tonight. ${link(facts.ledger)}`);
  for (const { item, question } of questions) lines.push(`- \`${item.itemId}\`: ${question.text} ${link(question.evidence)}`);

  lines.push("", SECTIONS.looksWrong);
  const wrong = facts.items.flatMap((item) => item.looksWrong.map((entry) => ({ item, entry })));
  if (wrong.length === 0) lines.push(`- Nothing was flagged. ${link(facts.ledger)}`);
  for (const { item, entry } of wrong) lines.push(`- **Looks wrong**: \`${item.itemId}\`: ${entry.statement} ${link(entry.evidence)}`);

  lines.push("", SECTIONS.failed);
  const gaveUp = facts.items.filter(({ outcome }) => outcome === "gave-up");
  if (gaveUp.length === 0 && facts.crashes.length === 0 && facts.pauses.length === 0) lines.push(`- Nothing failed. ${link(facts.ledger)}`);
  for (const item of gaveUp) lines.push(`- **Gave up**: \`${item.itemId}\`: ${item.reason ?? "no reason recorded"}. ${link(item.evidence)}`);
  for (const crash of facts.crashes) {
    const where = crash.step === undefined ? "" : ` during ${crash.step}${crash.itemId === undefined ? "" : ` of \`${crash.itemId}\``}`;
    lines.push(`- Killed${where} at ${crash.at} (${crash.source === "chaos" ? "chaos kill" : "found on restart"}); the night resumed from its checkpoints. ${link(crash.evidence)}`);
  }
  for (const pause of facts.pauses) lines.push(`- Paused for a usage limit on \`${pause.itemId}\` at ${pause.at}; not a failure. ${link(pause.evidence)}`);

  lines.push("", SECTIONS.numbers);
  const { before, after } = facts.measures;
  if (before === undefined && after === undefined) lines.push(`- Not measured. ${link(facts.ledger)}`);
  for (const [name, measure] of [["Before", before], ["After", after]] as const) {
    if (measure === undefined) continue;
    lines.push(`- ${name}: ${String(measure.tests.passes)} passing, ${String(measure.tests.failures)} failing, ${String(measure.tests.pending)} pending at [${short(measure.commit)}](${measure.commitUrl}). ${link(measure.evidence)}`);
  }

  if (facts.cost !== undefined) {
    lines.push("", SECTIONS.cost, `- ${String(facts.cost.usd)} USD, as ${facts.cost.provider} measured it. ${link(facts.cost.evidence)}`);
  }

  lines.push("", SECTIONS.details);
  if (facts.ranMinutes !== undefined && facts.runs !== undefined && facts.restarts !== undefined) {
    const restarts = facts.restarts === 1 ? "1 restart" : `${String(facts.restarts)} restarts`;
    lines.push(`- The night ran ${String(facts.ranMinutes)} min, counting only time it was running, in ${String(facts.runs)} runs (${restarts}). ${link(facts.ledger)}`);
  }
  for (const item of facts.items) {
    lines.push(`- \`${item.itemId}\`: ${item.label}${item.minutes === undefined ? "" : `, ${String(item.minutes)} min`}, ${String(item.reasonsKept)} reasons kept. ${link(item.evidence)}`);
  }
  for (const resume of facts.resumes) lines.push(`- Resumed at ${resume.at}. ${link(resume.evidence)}`);
  return `${lines.join("\n")}\n`;
}
