/**
 * What fake mode (`KEEPER_FAKES=1`) works on: a small made-up survey, sources with quotes the quote checker
 * accepts, scripted Historian and Skeptic answers, and checks that run one tiny real test file.
 *
 * Nothing here reaches the network or the target clone.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckOutcome } from "../checks/run-checks.ts";
import { runCommand } from "../command.ts";
import type { Source } from "../evidence/sources.ts";
import type { Dossier, SkepticVerdicts, WorkItem } from "../schemas.ts";
import type { SurveyResult } from "../surveyor/survey.ts";
import { sha } from "./fakes.ts";

/** The fake target's base commit. */
export const FAKE_BASE = sha("fake-base");
export const FAKE_ITEM_COUNT = 6;

export function fakeSurvey(): SurveyResult {
  const items: WorkItem[] = Array.from({ length: FAKE_ITEM_COUNT }, (_, index) => ({
    id: `fake-${String(index + 1)}`,
    file: "lib/fake.js",
    functionName: `Fake.step${String(index + 1)}`,
    baseCommit: FAKE_BASE,
    score: FAKE_ITEM_COUNT - index,
    signals: { ownershipShare: 1 },
  }));
  return {
    commit: FAKE_BASE,
    surveyedAt: "2026-12-21T00:00:00.000Z",
    sources: {
      ownership: { available: true, people: 1, botLinesLeftOut: 0 },
      coverage: { available: false, reason: "fake mode", unmatchedFiles: [] },
      sonar: { available: false, reason: "fake mode" },
    },
    items,
    locations: Object.fromEntries(items.map(({ id }, index) => [id, { startLine: 10 * index + 1, endLine: 10 * index + 5 }])),
  };
}

const quoteFor = (item: WorkItem): string => `${item.functionName} must refuse a closed archive`;

export function fakeSources(item: WorkItem): readonly Source[] {
  return [
    {
      kind: "issue",
      id: "7",
      repo: "upstream/fake",
      fetchedAt: "2026-12-21T00:00:00.000Z",
      untrusted: true,
      state: "closed",
      mergeCommit: null,
      parts: [{ field: "body", text: `We agreed that ${quoteFor(item)}, because callers rely on it.` }],
    },
  ];
}

/** `plant` is text a test wants to see removed everywhere, such as a fake token in the model's reply. */
export function fakeDossier(item: WorkItem, plant = ""): Dossier {
  return {
    itemId: item.id,
    behaviours: [
      { id: "refuses-closed", statement: `Refuses a closed archive${plant === "" ? "" : ` (${plant})`}`, looksWrong: false, reasons: [{ kind: "issue", id: "7", quote: quoteFor(item) }] },
      { id: "keeps-order", statement: "Keeps entries in the order they were added", looksWrong: true, reasons: [] },
    ],
    questions: [{ behaviourId: "keeps-order", text: "Should entries keep the order they were added in?" }],
  };
}

export const fakeVerdicts: SkepticVerdicts = { verdicts: [{ behaviourId: "refuses-closed", reasonIndex: 0, keep: true, why: "The issue explains why." }] };

/** Writes one tiny real test file and runs it three times, as the real checks run the target's tests. */
export async function fakeChecks(worktree: string): Promise<CheckOutcome> {
  const dir = join(worktree, ".keeper-checks");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "tiny.test.mjs");
  writeFileSync(file, 'import assert from "node:assert/strict";\nassert.equal([1, 2].length, 2);\n');
  for (let run = 1; run <= 3; run += 1) {
    const result = await runCommand(process.execPath, [file], { cwd: dir, env: { PATH: process.env["PATH"] ?? "" } });
    if (result.code !== 0) return { ok: false, reason: `fake check run ${String(run)} failed` };
  }
  return { ok: true, checks: { allowedPaths: true, passingRuns: 3, canFail: true }, canFail: [] };
}
