import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CheckpointStore } from "../checkpoint-store.ts";
import type { CheckOutcome } from "../checks/run-checks.ts";
import { Ledger } from "../ledger.ts";
import type { ActionContext } from "../ports.ts";
import { createRedactor } from "../redact.ts";
import type { WorkItem } from "../schemas.ts";
import { fakeSources } from "../testing/fake-night.ts";
import { createFakePorts, readCalls, sha } from "../testing/fakes.ts";
import { createItemSteps, runItem, WORKFLOW_ID } from "./workflow.ts";

const ITEM: WorkItem = { id: "core-append", file: "lib/core.js", functionName: "Archiver.append", baseCommit: sha("base"), score: 1, signals: {} };
const OK: CheckOutcome = { ok: true, checks: { allowedPaths: true, passingRuns: 3, canFail: true }, canFail: [] };
/** The quote the fake sources hold for this item. */
const quote = `${ITEM.functionName} must refuse a closed archive`;
const DOSSIER = {
  itemId: ITEM.id,
  behaviours: [{ id: "refuses", statement: "Refuses a closed archive", looksWrong: false, reasons: [{ kind: "issue" as const, id: "7", quote }] }],
  questions: [],
  rejected: [],
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harness() {
  const dir = mkdtempSync(join(tmpdir(), "kk-retry-"));
  dirs.push(dir);
  const world = join(dir, "world");
  mkdirSync(world);
  const sonar = { ok: false };
  const ports = createFakePorts(world, {
    sonar: (_pull, head) => (sonar.ok ? { gate: { status: "OK", commit: head }, analysedCommit: head, failures: [] } : { gate: { status: "NONE", commit: head }, note: "no analysis", failures: [] }),
  });
  const redact = createRedactor([]);
  const context: ActionContext = { ...ports, processes: { track: (_id, work) => work({}) } };
  const night = { ledger: new Ledger(join(dir, "ledger.jsonl"), redact), checkpoints: new CheckpointStore(join(dir, "checkpoints"), redact), context };
  const run = (key: string, options: { readonly checks?: CheckOutcome; readonly retryGateFrom?: Readonly<Record<string, unknown>>; readonly actionKey?: string } = {}) =>
    runItem({
      itemId: key,
      night,
      steps: createItemSteps({
        itemId: ITEM.id,
        key: options.actionKey ?? ITEM.id,
        night,
        sonar: ports.sonar,
        ci: ports.ci,
        gate: { timing: { ciAppearMs: 2_000, ciWaitMs: 2_000, sonarWaitMs: 150, pollMs: 10 } },
        loadItem: () => ITEM,
        sources: () => Promise.resolve(fakeSources(ITEM)),
        models: { historian: "hand-written", skeptic: "hand-written" },
        prepareWorktree: () => Promise.resolve(join(world, "worktrees", options.actionKey ?? ITEM.id)),
        checks: () => Promise.resolve(options.checks ?? OK),
        publish: true,
        fixedDossier: DOSSIER,
        ...(options.retryGateFrom === undefined ? {} : { retryGateFrom: options.retryGateFrom }),
      }),
    });
  const finishedBag = (key: string) => {
    const saved = night.checkpoints.load(key, WORKFLOW_ID);
    return (saved?.checkpoint.state["nodes"] as Record<string, { content: Record<string, unknown> }>)["record"]?.content;
  };
  return { world, sonar, night, run, finishedBag };
}

describe("a retry of a parked item", () => {
  it("with an open pull request re-runs only the gate and merge, on its own workflow key, and only once", async () => {
    const { world, sonar, night, run, finishedBag } = harness();
    await run(ITEM.id);
    expect(night.ledger.verdictFor(ITEM.id)).toMatchObject({ outcome: "parked", pullRequest: 1 });
    sonar.ok = true;
    const bag = finishedBag(ITEM.id);
    if (bag === undefined) throw new Error("no finished bag");
    await run("core-append#retry", { retryGateFrom: bag });
    expect(night.ledger.verdictFor(ITEM.id)).toMatchObject({ outcome: "merged", pullRequest: 1 });
    expect(readCalls(world).map(({ kind }) => kind)).toEqual(["push", "open-pr", "merge"]);
    expect(await run("core-append#retry", { retryGateFrom: bag })).toEqual({ state: "already-finished" });
    expect(readCalls(world).map(({ kind }) => kind)).toEqual(["push", "open-pr", "merge"]);
  }, 30_000);

  it("parked before a pull request gets one new attempt with a new session on keeper/<id>-retry", async () => {
    const { world, sonar, night, run } = harness();
    await run(ITEM.id, { checks: { ok: false, reason: "run 1 failed" } });
    expect(night.ledger.verdictFor(ITEM.id)).toMatchObject({ outcome: "parked", reason: "checks failed: run 1 failed" });
    expect(readCalls(world)).toEqual([]);
    sonar.ok = true;
    await run("core-append-retry", { actionKey: "core-append-retry" });
    expect(night.ledger.verdictFor(ITEM.id)).toMatchObject({ outcome: "merged" });
    expect(readCalls(world).filter(({ kind }) => kind === "push")).toMatchObject([{ branch: "keeper/core-append-retry" }]);
    expect(night.ledger.action("core-append-retry/write/1")?.detail).toMatchObject({ sessionId: "keeper-core-append-retry-1" });
    expect(night.ledger.action("core-append/write/1")?.detail).toMatchObject({ sessionId: "keeper-core-append-1" });
  }, 30_000);
});
