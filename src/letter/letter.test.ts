import { describe, expect, it } from "vitest";
import type { LedgerRecord } from "../ledger.ts";
import { buildFacts, type NumberedRecord } from "./facts.ts";
import { markdownToHtml, renderHtml } from "./render.ts";
import { templateLetter } from "./template.ts";
import { missingParts, verifyLetter } from "./verify.ts";
import { produceLetter } from "./writer.ts";

const AT = "2026-12-22T00:00:00.000Z";
const BASE = "1".repeat(40);
const HEAD = "ab".repeat(20);
const MERGE = "cd".repeat(20);
const FORK = "owner/fork";
const AUTHORS = ["Jane Q Maintainer", "jane@example.org"];

const records: LedgerRecord[] = [
  { type: "night", at: AT, event: "start", pid: 1, hours: 6, deadline: "2026-12-22T06:00:00.000Z" },
  { type: "night", at: AT, event: "measure", phase: "before", commit: BASE, tests: { passes: 120, failures: 0, pending: 3 } },
  { type: "intent", at: AT, id: "core-append/investigate", itemId: "core-append", action: "investigate", detail: { baseCommit: BASE, models: { historian: "h", skeptic: "s" } } },
  {
    type: "done",
    at: AT,
    id: "core-append/investigate",
    how: "acted",
    result: {
      dossier: {
        itemId: "core-append",
        behaviours: [
          { id: "throws", statement: "Throws after finalize", looksWrong: false, reasons: [{ kind: "issue", id: "7", quote: "append must throw once finalized" }] },
          { id: "drops-empty", statement: "Silently drops an empty name", looksWrong: true, reasons: [] },
        ],
        questions: [{ behaviourId: "drops-empty", text: "Should an empty name be an error?" }],
      },
      verdicts: { verdicts: [{ behaviourId: "throws", reasonIndex: 0, keep: true, why: "ok" }] },
      handoffChain: ["historian", "skeptic"],
      models: { historian: "h", skeptic: "s" },
    },
  },
  { type: "intent", at: AT, id: "core-append/merge", itemId: "core-append", action: "merge", detail: { number: 4, branch: "keeper/core-append", headCommit: HEAD } },
  { type: "done", at: AT, id: "core-append/merge", how: "acted", result: { number: 4, headCommit: HEAD, mergeCommit: MERGE } },
  { type: "verdict", at: AT, verdict: { outcome: "merged", itemId: "core-append", pullRequest: 4, headCommit: HEAD, gate: { status: "OK", commit: HEAD }, checks: { allowedPaths: true, passingRuns: 3, canFail: true }, ci: { status: "success", commit: HEAD } } },
  { type: "verdict", at: AT, verdict: { outcome: "parked", itemId: "core-symlink", reason: "no CI checks appeared on the head within 10 min", pullRequest: 5, headCommit: HEAD } },
  { type: "night", at: AT, event: "crash", source: "chaos", killedAt: "2026-12-22T01:00:00.000Z", step: "write", itemId: "core-symlink" },
  { type: "night", at: AT, event: "resume", pid: 2 },
  { type: "night", at: "2026-12-22T02:00:00.000Z", event: "stop", reason: "finished" },
];
const numbered: NumberedRecord[] = records.map((record, index) => ({ line: index + 1, record }));
const facts = buildFacts(numbered, { night: "n1", fork: FORK });

describe("letter facts", () => {
  it("come from the ledger only: labels, pull requests, merge commits, why-notes, questions and looks-wrong flags", () => {
    const [merged, parked] = facts.items;
    expect(merged).toMatchObject({
      itemId: "core-append",
      label: "Safe",
      pullRequest: { number: 4, url: `https://github.com/${FORK}/pull/4` },
      mergeCommit: { sha: MERGE },
      whyNote: { path: "docs/why/core-append.md", url: `https://github.com/${FORK}/blob/${MERGE}/docs/why/core-append.md` },
      questions: [{ text: "Should an empty name be an error?", looksWrong: true }],
      looksWrong: [{ statement: "Silently drops an empty name" }],
      evidence: { link: "ledger.jsonl#L7" },
    });
    expect(parked).toMatchObject({ itemId: "core-symlink", label: "Needs you", pullRequest: { number: 5 } });
    expect(facts.counts).toMatchObject({ merged: 1, parked: 1, gaveUp: 0, crashes: 1, resumes: 1 });
    expect(facts.measures.before?.tests.passes).toBe(120);
    expect(facts.measures.after).toBeUndefined();
    expect(facts.cost).toBeUndefined();
    expect(facts.wallMinutes).toBe(120);
  });
});

describe("the letter checker", () => {
  const good = `- **Safe**: \`core-append\` in [PR #4](https://github.com/${FORK}/pull/4), merged as [${MERGE.slice(0, 7)}](https://github.com/${FORK}/commit/${MERGE}). [ledger L7](ledger.jsonl#L7)`;

  it("keeps a line whose every number, pull request, commit and link is in the facts", () => {
    expect(verifyLetter(good, facts, AUTHORS)).toEqual({ markdown: good, removed: 0, reasons: [] });
  });

  it.each([
    ["a made-up number", "- 4000 tests were added tonight. [ledger](ledger.jsonl)", "a number that is not in the facts"],
    ["an unknown pull request", "- See PR #77 for more. [ledger](ledger.jsonl)", "a pull request that is not in the facts"],
    ["an unknown pull request link", `- See [PR #4](https://github.com/${FORK}/pull/77). [ledger](ledger.jsonl)`, "a link that is not in the facts"],
    ["a fake sha", "- It was merged as deadbeef1234567. [ledger](ledger.jsonl)", "a commit that is not in the facts"],
    ["no evidence link", "- Everything went well tonight.", "no evidence link"],
    ["a bare URL", "- Read https://example.com/x for more. [ledger](ledger.jsonl)", "a URL that is not an evidence link"],
    ["an author's name", "- Jane Q Maintainer wrote this function. [ledger](ledger.jsonl)", "names a person"],
    ["an author's email", "- Ask JANE@example.org about it. [ledger](ledger.jsonl)", "names a person"],
  ])("removes a line with %s", (_name, line, reason) => {
    const checked = verifyLetter(`# Title\n\n${good}\n${line}`, facts, AUTHORS);
    expect(checked.markdown).toBe(`# Title\n\n${good}`);
    expect(checked).toMatchObject({ removed: 1, reasons: [reason] });
  });

  it("lets the template through untouched, with every required part in order", () => {
    const letter = templateLetter(facts);
    const checked = verifyLetter(letter, facts, AUTHORS);
    expect(checked.removed).toBe(0);
    expect(missingParts(checked.markdown, facts)).toEqual([]);
    expect(letter).toContain("## Needs you\n- **Needs you**: `core-symlink`: no CI checks appeared on the head within 10 min; [PR #5]");
    expect(letter).toContain("- Before: 120 passing, 0 failing, 3 pending");
    expect(letter).not.toContain("## Cost");
    expect(letter).not.toMatch(/After:/);
  });
});

describe("producing the letter", () => {
  it("uses the model's letter when it passes the checks, and counts what was removed", async () => {
    const draft = `${templateLetter(facts)}- 99 bonus lines. [ledger](ledger.jsonl)\n`;
    const result = await produceLetter(facts, AUTHORS, () => Promise.resolve(draft));
    expect(result).toMatchObject({ source: "model", removed: 1 });
    expect(result.markdown).not.toContain("bonus");
  });

  it("falls back to the template when there is no model, the model fails, or a required part is lost", async () => {
    expect(await produceLetter(facts, AUTHORS, undefined)).toMatchObject({ source: "template", fallback: "no model is available" });
    expect(await produceLetter(facts, AUTHORS, () => Promise.reject(new Error("usage limit")))).toMatchObject({ source: "template", fallback: "the model failed: usage limit" });
    const lost = await produceLetter(facts, AUTHORS, () => Promise.resolve("# Letter\n\n**Summary:** all good. [ledger](ledger.jsonl)\n\n## Safe now\n- Fine. [ledger](ledger.jsonl)\n"));
    expect(lost.source).toBe("template");
    expect(lost.fallback).toContain("## Needs you");
    const unsupportedSummary = await produceLetter(facts, AUTHORS, () => Promise.resolve(templateLetter(facts).replace("**Summary:** 1 merged", "**Summary:** 9876 merged")));
    expect(unsupportedSummary).toMatchObject({ source: "template", fallback: "the checked letter lost summary" });
  });
});

describe("an item still running when the night stopped", () => {
  const running: LedgerRecord[] = [
    { type: "night", at: AT, event: "start", pid: 1, hours: 0.5, deadline: "2026-12-22T00:30:00.000Z" },
    { type: "night", at: AT, event: "item-start", itemId: "core-append", key: "core-append", attempt: "first" },
    { type: "intent", at: AT, id: "core-append/open-pr", itemId: "core-append", action: "open-pr", detail: { branch: "keeper/core-append", headCommit: HEAD, title: "t", body: "b" } },
    { type: "done", at: AT, id: "core-append/open-pr", how: "observed", result: { number: 1, branch: "keeper/core-append", headCommit: HEAD, state: "open" } },
    { type: "night", at: "2026-12-22T00:30:00.000Z", event: "stop", reason: "deadline" },
  ];
  const runningFacts = buildFacts(running.map((record, index) => ({ line: index + 1, record })), { night: "n2", fork: FORK });

  it("is in the facts as unfinished, with its open pull request", () => {
    expect(runningFacts.unfinished).toEqual([{ itemId: "core-append", key: "core-append", pullRequest: { number: 1, url: `https://github.com/${FORK}/pull/1` }, evidence: { text: "ledger L2", link: "ledger.jsonl#L2" } }]);
    expect(runningFacts.counts.unfinished).toBe(1);
    expect(runningFacts.stopReason).toBe("deadline");
  });

  it("shows under Needs you in the template, with its pull request link", () => {
    const letter = templateLetter(runningFacts);
    expect(verifyLetter(letter, runningFacts, AUTHORS).removed).toBe(0);
    expect(letter).toContain(`## Needs you\n- **Unfinished**: \`core-append\` was still running when the night stopped (deadline); [PR #1](https://github.com/${FORK}/pull/1) is open.`);
    expect(missingParts(letter, runningFacts)).toEqual([]);
  });

  it("makes a model letter that leaves it out of Needs you fall back to the template", async () => {
    const silent = templateLetter(runningFacts).replace(/## Needs you\n- \*\*Unfinished\*\*[^\n]*\n/, "## Needs you\n- Nothing parked tonight. [ledger](ledger.jsonl)\n");
    const result = await produceLetter(runningFacts, AUTHORS, () => Promise.resolve(silent));
    expect(result).toMatchObject({ source: "template", fallback: "the checked letter lost core-append under ## Needs you" });
    expect(result.markdown).toContain("**Unfinished**: `core-append`");
  });
});

describe("letter.html", () => {
  const html = renderHtml(`${templateLetter(facts)}- <script>alert(1)</script> [x](javascript:alert(1)) <img src=x onerror=y>\n`, "Knowledge Keeper: n1");

  it("is self-contained: no script, stylesheet link, image or source attribute", () => {
    expect(html).not.toMatch(/<script|<link|<img|<iframe|<[^>]*\ssrc=|javascript:/i);
    expect(html).toContain("<style>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("folds the details and keeps the evidence links", () => {
    expect(html).toMatch(/<details>\n<summary>Details<\/summary>[\s\S]*<\/details>/);
    expect(html).toContain(`<a href="https://github.com/${FORK}/pull/4">PR #4</a>`);
    expect(html).toContain('<a href="ledger.jsonl#L7">ledger L7</a>');
    expect(markdownToHtml("- a **b** `c`")).toBe("<ul>\n<li>a <strong>b</strong> <code>c</code></li>\n</ul>");
  });
});
