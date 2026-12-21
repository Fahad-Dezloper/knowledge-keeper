/**
 * One small crew for the kill test: the shared item workflow (src/item/workflow.ts), a real Omega workflow,
 * on fakes: scripted Historian and Skeptic with a real handoff, a fake Tirion, and fake checks.
 * At `killPoint` it writes `<world>/reached` and hangs, so the test can kill it exactly there.
 * The same command starts and resumes.
 *
 *   node crew-child.ts <runsDir> <world> [killPoint] [scenario]
 *
 * Scenarios: `green` (default) merges at once; `repair` fails CI on the first head, so one repair round runs;
 * `ci-red` fails CI on every head, so two repair rounds run and the item parks; `sonar-none` never gets an
 * analysis and parks; `outside` has a pull request that changes a file outside test/ and parks.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Source } from "../evidence/sources.ts";
import { writeFlushed } from "../files.ts";
import { createItemSteps, runItem } from "../item/workflow.ts";
import { openNight } from "../night.ts";
import type { CiState } from "../ports.ts";
import type { Dossier, SkepticVerdicts, WorkItem } from "../schemas.ts";
import { recordEffect } from "./effects.ts";
import { createFakePorts, sha } from "./fakes.ts";
import { appendJsonLine } from "./jsonl.ts";

const ITEM = "core-append";
const SECRET = "planted-secret-7f3a";

const [runsDir, world, killPoint, scenario = "green"] = process.argv.slice(2);
if (runsDir === undefined || world === undefined) throw new Error("Usage: crew-child <runsDir> <world> [killPoint] [scenario]");
/** The fake Tirion's first round writes these, so this is the first head. */
const FIRST_HEAD = sha(["test/part-1.js", "test/part-2.js", "test/part-3.js"].join());
const RED: CiState = { state: "failure", runs: ["fake-ci"], failures: [{ name: "fake-ci", conclusion: "failure", details: ["1 failing"] }] };

const reached = join(world, "reached");
const killable = !existsSync(reached);
const pause = async (point: string): Promise<void> => {
  if (!killable || point !== killPoint) return;
  writeFlushed(reached, point, "w");
  await new Promise(() => setInterval(() => undefined, 1_000));
};

const item: WorkItem = { id: ITEM, file: "lib/core.js", functionName: "append", baseCommit: sha("base"), score: 1, signals: {} };
const QUOTE = "append must throw once finalized";
const sources: readonly Source[] = [
  { kind: "issue", id: "7", repo: "upstream/lib", fetchedAt: "2026-12-21T00:00:00.000Z", untrusted: true, state: "closed", mergeCommit: null, parts: [{ field: "body", text: `We agreed: ${QUOTE}.` }] },
];
const dossier: Dossier = {
  itemId: ITEM,
  behaviours: [{ id: "throws", statement: `Throws when closed (${SECRET})`, looksWrong: false, reasons: [{ kind: "issue", id: "7", quote: QUOTE }] }],
  questions: [],
};
const verdicts: SkepticVerdicts = { verdicts: [{ behaviourId: "throws", reasonIndex: 0, keep: true, why: "The issue says so." }] };

const ports = createFakePorts(world, {
  pause,
  ...(killable && killPoint === "tirion:middle" ? { holdTirionRound: 1 } : {}),
  ...(killable && killPoint === "repair:tirion:middle" ? { holdTirionRound: 2 } : {}),
  ...(scenario === "repair" ? { ci: (head: string): CiState => (head === FIRST_HEAD ? RED : { state: "success", runs: ["fake-ci"] }) } : {}),
  ...(scenario === "ci-red" ? { ci: (): CiState => RED } : {}),
  ...(scenario === "sonar-none" ? { sonar: (_pull: number, head: string) => ({ gate: { status: "NONE" as const, commit: head }, note: "SonarQube lists no analysis of pull request 1", failures: [] }) } : {}),
  ...(scenario === "outside" ? { pullFiles: ["test/part-1.js", "README.md"] } : {}),
  investigation: { input: { item, code: { startLine: 1, endLine: 3, text: "function append() {}" }, sources }, dossier, verdicts },
});
const night = await openNight({ runsDir, night: "test-night", ports, secrets: [SECRET] });
appendJsonLine(join(world, "recovery.jsonl"), night.recovery);

const steps = createItemSteps({
  itemId: ITEM,
  night,
  sonar: ports.sonar,
  ci: ports.ci,
  gate: { timing: { ciAppearMs: 5_000, ciWaitMs: 5_000, sonarWaitMs: scenario === "sonar-none" ? 200 : 5_000, pollMs: 10 } },
  loadItem: () => item,
  sources: () => Promise.resolve(sources),
  models: { historian: "scripted-historian", skeptic: "scripted-skeptic" },
  prepareWorktree: () => {
    const dir = join(world, "worktrees", ITEM);
    mkdirSync(dir, { recursive: true });
    return Promise.resolve(dir);
  },
  checks: async (changes) => {
    if (!changes.sessionId.endsWith("-1")) {
      recordEffect(world, "repair-checks", "started");
      await pause("repair:checks");
      recordEffect(world, "repair-checks", "finished");
      return { ok: true, checks: { allowedPaths: true, passingRuns: 3, canFail: true }, canFail: [] };
    }
    recordEffect(world, "checks", "started");
    await pause("check:runs");
    await pause("check:can-fail");
    recordEffect(world, "checks", "finished");
    return { ok: true, checks: { allowedPaths: true, passingRuns: 3, canFail: true }, canFail: [] };
  },
  publish: true,
});

await runItem({
  itemId: ITEM,
  night,
  steps,
  wrap: async (name, run) => {
    recordEffect(world, name, "started");
    await pause(`${name}:start`);
    const result = await run();
    recordEffect(world, name, "finished");
    await pause(`${name}:end`);
    return result;
  },
});
night.close();
