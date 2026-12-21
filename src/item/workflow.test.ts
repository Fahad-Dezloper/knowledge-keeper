import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CheckpointStore } from "../checkpoint-store.ts";
import type { CheckOutcome } from "../checks/run-checks.ts";
import type { Source } from "../evidence/sources.ts";
import { Ledger } from "../ledger.ts";
import type { ActionContext, TirionPort } from "../ports.ts";
import { createRedactor } from "../redact.ts";
import type { ChangeSet, VerifiedDossier, WorkItem } from "../schemas.ts";
import { UsageLimitPause } from "../scribe/report.ts";
import { createItemSteps, finishedBag, runItem, type ItemDeps } from "./workflow.ts";

const BASE = "b".repeat(40);
const ITEM: WorkItem = { id: "core-append", file: "lib/core.js", functionName: "Archiver.append", baseCommit: BASE, score: 1, signals: {} };
const REAL = "append must throw once finalized";
const SOURCES: readonly Source[] = [
  { kind: "issue", id: "7", repo: "upstream/lib", fetchedAt: "2026-12-21T00:00:00.000Z", untrusted: true, state: "closed", mergeCommit: null, parts: [{ field: "body", text: `We agreed: ${REAL}.` }] },
];
const FIXED: VerifiedDossier = {
  itemId: "core-append",
  behaviours: [
    {
      id: "throws",
      statement: "append throws after finalize",
      looksWrong: false,
      reasons: [
        { kind: "issue", id: "7", quote: REAL },
        { kind: "issue", id: "7", quote: "a quote that nobody ever wrote" },
      ],
    },
  ],
  questions: [],
  rejected: [],
};
const OK: CheckOutcome = { ok: true, checks: { allowedPaths: true, passingRuns: 3, canFail: true }, canFail: [] };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harness(options: { tirion?: Partial<TirionPort>; checks?: CheckOutcome; git?: ActionContext["git"]; github?: ActionContext["github"] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kk-item-"));
  dirs.push(dir);
  const redact = createRedactor([]);
  const refuse = (): never => {
    throw new Error("not in a single-item run");
  };
  const tirionRuns: string[] = [];
  const complete: ChangeSet = {
    itemId: "core-append",
    sessionId: "keeper-core-append-1",
    baseCommit: BASE,
    result: "complete",
    tirionSessionId: "sess_00aa",
    headCommit: "c".repeat(40),
    changedFiles: ["test/keeper-core-append.js", "docs/why/core-append.md"],
    model: "m",
  };
  const tirion: TirionPort = {
    run: (request) => {
      tirionRuns.push(request.prompt);
      return Promise.resolve();
    },
    inspect: () => Promise.resolve(complete),
    ...options.tirion,
  };
  const context: ActionContext = {
    git: options.git ?? { remoteHead: refuse, push: refuse },
    github: options.github ?? { pullRequests: refuse, openPullRequest: refuse, merge: refuse, pullFiles: refuse },
    tirion,
    investigator: { investigate: refuse },
    processes: { track: (_itemId, work) => work({}) },
  };
  const open = () => ({ ledger: new Ledger(join(dir, "ledger.jsonl"), redact), checkpoints: new CheckpointStore(join(dir, "checkpoints"), redact), context });
  const deps = (night: ReturnType<typeof open>): ItemDeps => ({
    itemId: "core-append",
    night,
    sonar: { gate: refuse },
    ci: { checks: refuse },
    gate: { timing: { ciAppearMs: 1, ciWaitMs: 1, sonarWaitMs: 1, pollMs: 1 } },
    loadItem: () => ITEM,
    sources: () => Promise.resolve(SOURCES),
    models: { historian: "hand-written", skeptic: "hand-written" },
    prepareWorktree: () => Promise.resolve(dir),
    checks: () => Promise.resolve(options.checks ?? OK),
    publish: false,
    fixedDossier: FIXED,
  });
  return { open, deps, tirionRuns };
}

describe("the gate adopts a pull request's head that the operator brought up to date with its base", () => {
  const CHECKED = "c".repeat(40);
  const MOVED = "d".repeat(40);
  const MERGE = "e".repeat(40);

  function world(adoption: string | undefined) {
    const calls: string[] = [];
    let head = CHECKED;
    let state: "open" | "merged" = "open";
    const github: ActionContext["github"] = {
      pullRequests: () => Promise.resolve([{ number: 1, branch: "keeper/core-append", headCommit: head, state, ...(state === "merged" ? { mergeCommit: MERGE } : {}) }]),
      openPullRequest: ({ headCommit }) => {
        calls.push(`open ${headCommit.slice(0, 1)}`);
        // The operator merges the base branch into the keeper branch right after the pull request opens.
        head = MOVED;
        return Promise.resolve({ number: 1, branch: "keeper/core-append", headCommit, state: "open" as const });
      },
      merge: ({ headCommit }) => {
        calls.push(`merge ${headCommit.slice(0, 1)}`);
        state = "merged";
        return Promise.resolve({ mergeCommit: MERGE });
      },
      pullFiles: () => Promise.resolve(["test/keeper-core-append.js", "docs/why/core-append.md"]),
    };
    const git: ActionContext["git"] = {
      remoteHead: () => Promise.resolve(undefined),
      push: ({ commit }) => {
        calls.push(`push ${commit.slice(0, 1)}`);
        return Promise.resolve();
      },
    };
    const { open, deps } = harness({ git, github });
    const night = open();
    const adoptions: string[] = [];
    const itemDeps: ItemDeps = {
      ...deps(night),
      publish: true,
      ci: { checks: (commit) => Promise.resolve(commit === MOVED ? { state: "success", runs: ["build (18.x)", "build (20.x)", "sonarcloud"] } : { state: "none" }) },
      sonar: { gate: ({ headCommit }) => Promise.resolve(headCommit === MOVED ? { gate: { status: "OK", commit: MOVED }, analysedCommit: MOVED, failures: [] } : { gate: { status: "NONE", commit: headCommit }, failures: [] }) },
      adoptHead: (checked, moved) => {
        adoptions.push(`${checked.slice(0, 1)}>${moved.slice(0, 1)}`);
        return Promise.resolve(adoption);
      },
    };
    return { night, itemDeps, calls, adoptions };
  }

  it("judges and merges the new head, with the head-commit match, when the merge leaves the item's files as checked", async () => {
    const { night, itemDeps, calls, adoptions } = world(undefined);
    await runItem({ itemId: "core-append", night, steps: createItemSteps(itemDeps) });
    expect(adoptions).toEqual(["c>d"]);
    expect(calls).toEqual(["push c", "open c", "merge d"]);
    expect(night.ledger.verdictFor("core-append")).toMatchObject({ outcome: "merged", pullRequest: 1, headCommit: MOVED, gate: { status: "OK", commit: MOVED }, ci: { status: "success", commit: MOVED } });
    expect(night.ledger.action("core-append/merge")?.result).toEqual({ number: 1, headCommit: MOVED, mergeCommit: MERGE });
  });

  it("waits for the checked head as before, and parks saying why the new head was not adopted", async () => {
    const { night, itemDeps, calls } = world("d is not a merge commit (1 parents)");
    await runItem({ itemId: "core-append", night, steps: createItemSteps(itemDeps) });
    expect(calls).toEqual(["push c", "open c"]);
    expect(night.ledger.verdictFor("core-append")).toMatchObject({ outcome: "parked", headCommit: CHECKED });
    const verdict = night.ledger.verdictFor("core-append");
    expect(verdict !== undefined && "reason" in verdict ? verdict.reason : "").toMatch(
      new RegExp(`^pull request #1 still shows head ${MOVED}, not ${CHECKED}, .*; pull request #1 shows ${MOVED}, which the Gatekeeper does not adopt: d is not a merge commit \\(1 parents\\)$`),
    );
  });

  it("on a gate retry after a failed gate, adopts a second update, measured from the checked commit", async () => {
    const MOVED_AGAIN = "f".repeat(40);
    const { night, itemDeps, calls, adoptions } = world(undefined);
    let gateOk = false;
    const deps: ItemDeps = {
      ...itemDeps,
      sonar: {
        gate: ({ headCommit }) =>
          Promise.resolve(
            gateOk && headCommit === MOVED_AGAIN
              ? { gate: { status: "OK", commit: headCommit }, analysedCommit: headCommit, failures: [] }
              : { gate: { status: "ERROR", commit: headCommit }, analysedCommit: headCommit, failures: ["condition new_coverage: 0.0 (fails when LT 80)"] },
          ),
      },
      ci: { checks: () => Promise.resolve({ state: "success", runs: ["build (18.x)", "build (20.x)", "sonarcloud"] }) },
    };
    await runItem({ itemId: "core-append", night, steps: createItemSteps(deps) });
    expect(night.ledger.verdictFor("core-append")).toMatchObject({ outcome: "parked", headCommit: MOVED, reason: `quality gate ERROR for ${MOVED}, after 0 repair rounds` });
    const saved = finishedBag(night.checkpoints, "core-append");
    expect(saved).toMatchObject({ pull: { number: 1, headCommit: MOVED }, adopted: { from: CHECKED, to: MOVED } });
    if (saved === undefined) throw new Error("the first run did not finish");
    // The operator fixes the base branch and merges it into the keeper branch once more.
    const github = night.context.github;
    const moved: ActionContext["github"] = {
      ...github,
      pullRequests: async (branch) => (await github.pullRequests(branch)).map((pull) => (pull.state === "open" ? { ...pull, headCommit: MOVED_AGAIN } : pull)),
    };
    const retryNight = { ...night, context: { ...night.context, github: moved } };
    gateOk = true;
    await runItem({ itemId: "core-append#retry", night: retryNight, steps: createItemSteps({ ...deps, night: retryNight, retryGateFrom: saved }) });
    expect(adoptions).toEqual(["c>d", "c>f"]);
    expect(calls).toEqual(["push c", "open c", "merge f"]);
    expect(night.ledger.verdictFor("core-append")).toMatchObject({ outcome: "merged", headCommit: MOVED_AGAIN, gate: { status: "OK", commit: MOVED_AGAIN } });
  });
});

describe("one item with a hand-written dossier", () => {
  it("checks its quotes, runs the Scribe once, and parks by design without publishing", async () => {
    const { open, deps, tirionRuns } = harness();
    const night = open();
    const outcome = await runItem({ itemId: "core-append", night, steps: createItemSteps(deps(night)) });
    expect(outcome.state).toBe("finished");
    expect(tirionRuns).toHaveLength(1);
    // The made-up quote never reaches Tirion; it became a question.
    expect(tirionRuns[0]).toContain(REAL);
    expect(tirionRuns[0]).not.toContain("a quote that nobody ever wrote");
    expect(night.ledger.verdictFor("core-append")).toEqual({ outcome: "parked", itemId: "core-append", reason: "single-item run: every check passed; not pushed or merged by design" });
    // Run again: nothing runs.
    const again = open();
    expect(await runItem({ itemId: "core-append", night: again, steps: createItemSteps(deps(again)) })).toEqual({ state: "already-finished" });
    expect(tirionRuns).toHaveLength(1);
  });

  it("parks with the checks' reason when a check fails", async () => {
    const { open, deps } = harness({ checks: { ok: false, reason: "allowed paths: changed files outside test/ and docs/why/: lib/core.js" } });
    const night = open();
    await runItem({ itemId: "core-append", night, steps: createItemSteps(deps(night)) });
    expect(night.ledger.verdictFor("core-append")).toMatchObject({ outcome: "parked", reason: expect.stringContaining("lib/core.js") as string });
  });

  it("stops on a usage limit with the pause itself, and the same command later continues the write", async () => {
    let limited = true;
    let finished = false;
    const { open, deps, tirionRuns } = harness({
      tirion: {
        run: (request) => {
          tirionRuns.push(request.prompt);
          if (limited) return Promise.reject(new UsageLimitPause("Model usage limit reached", "2026-12-21T15:30:00.000Z"));
          finished = true;
          return Promise.resolve();
        },
        inspect: (request) =>
          Promise.resolve(
            finished
              ? { itemId: "core-append", sessionId: request.sessionId, baseCommit: BASE, result: "complete", tirionSessionId: "sess_00aa", headCommit: "c".repeat(40), changedFiles: ["test/a.js", "docs/why/core-append.md"], model: "m" }
              : { itemId: "core-append", sessionId: request.sessionId, baseCommit: BASE, result: "unknown", changedFiles: [] },
          ),
      },
    });
    const first = open();
    await expect(runItem({ itemId: "core-append", night: first, steps: createItemSteps(deps(first)) })).rejects.toBeInstanceOf(UsageLimitPause);
    expect(first.ledger.openActions().map(({ action }) => action)).toEqual(["write"]);
    limited = false;
    const second = open();
    const started: string[] = [];
    await runItem({
      itemId: "core-append",
      night: second,
      steps: createItemSteps(deps(second)),
      wrap: (name, run) => {
        started.push(name);
        return run();
      },
    });
    expect(started[0]).toBe("write");
    expect(tirionRuns).toHaveLength(2);
    expect(second.ledger.verdictFor("core-append")?.outcome).toBe("parked");
  });
});
