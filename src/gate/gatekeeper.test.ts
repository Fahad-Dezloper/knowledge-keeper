import { describe, expect, it } from "vitest";
import type { PullRequest } from "../actions.ts";
import { mergeRefusal } from "../item/workflow.ts";
import type { CiState, SonarReading } from "../ports.ts";
import { judgeHead, NO_ANALYSIS, runGate, type Clock, type JudgeDeps, type Judgement } from "./gatekeeper.ts";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const NEXT = "c".repeat(40);
const PULL = { number: 3, branch: "keeper/core-append" };
const TIMING = { ciAppearMs: 600_000, ciWaitMs: 1_800_000, sonarWaitMs: 1_800_000, pollMs: 30_000 };

function fakeClock(): Clock & { slept: number } {
  let now = 0;
  return {
    slept: 0,
    now: () => now,
    sleep(ms) {
      now += ms;
      this.slept += 1;
      return Promise.resolve();
    },
  };
}

const green: CiState = { state: "success", runs: ["build (18.x)", "build (20.x)"] };
const ok = (commit = HEAD): SonarReading => ({ gate: { status: "OK", commit }, analysedCommit: commit, failures: [] });
const none = (note: string, analysedCommit?: string): SonarReading => ({ gate: { status: "NONE", commit: HEAD }, note, failures: [], ...(analysedCommit ? { analysedCommit } : {}) });

interface Script {
  readonly pulls?: (call: number) => PullRequest[];
  readonly files?: string[];
  readonly ci?: (call: number) => CiState;
  readonly sonar?: (call: number) => SonarReading;
}

function deps(script: Script = {}): JudgeDeps & { clock: ReturnType<typeof fakeClock>; lines: string[] } {
  const counts = { pulls: 0, ci: 0, sonar: 0 };
  const lines: string[] = [];
  return {
    clock: fakeClock(),
    timing: TIMING,
    lines,
    report: (line) => lines.push(line),
    github: {
      pullRequests: () => Promise.resolve(script.pulls?.((counts.pulls += 1)) ?? [{ ...PULL, headCommit: HEAD, state: "open" }]),
      pullFiles: () => Promise.resolve(script.files ?? ["test/keeper-core-append.js", "docs/why/core-append.md"]),
    },
    ci: { checks: () => Promise.resolve(script.ci?.((counts.ci += 1)) ?? green) },
    sonar: { gate: () => Promise.resolve(script.sonar?.((counts.sonar += 1)) ?? ok()) },
  };
}

describe("judgeHead", () => {
  it("passes only with green CI and an OK gate, both for the head", async () => {
    const d = deps({ ci: (n) => (n < 3 ? { state: "pending", runs: ["build (20.x)"] } : green), sonar: (n) => (n < 5 ? none("SonarQube lists no analysis of pull request 3") : ok()) });
    await expect(judgeHead(d, PULL, HEAD)).resolves.toEqual({ kind: "pass", gate: { status: "OK", commit: HEAD }, ci: { status: "success", commit: HEAD, runs: green.runs } });
    expect(d.lines).toContain(`SonarQube for ${HEAD.slice(0, 12)}: waiting: SonarQube lists no analysis of pull request 3`);
  });

  it("waits for the pull request to show the head before reading its files", async () => {
    const d = deps({ pulls: (n) => [{ ...PULL, headCommit: n < 3 ? OLD : HEAD, state: "open" }] });
    expect((await judgeHead(d, PULL, HEAD)).kind).toBe("pass");
    expect(d.clock.slept).toBe(2);
  });

  it.each<[string, Script, RegExp]>([
    ["a file outside test/ and docs/why/", { files: ["test/keeper-x.js", "lib/core.js"] }, /^allowed paths: .*lib\/core\.js$/],
    ["a path that climbs", { files: ["test/../lib/core.js"] }, /^allowed paths/],
    ["no files", { files: [] }, /changes no files/],
    ["a closed pull request", { pulls: () => [{ ...PULL, headCommit: HEAD, state: "closed" }] }, /is closed, not open/],
    ["a missing pull request", { pulls: () => [] }, /was not found/],
    ["a head that never shows", { pulls: () => [{ ...PULL, headCommit: OLD, state: "open" }] }, /still shows head b{40}/],
    ["no CI checks in time, which is not a pass", { ci: () => ({ state: "none" }) }, /^no CI checks appeared for a{40} within 10 min; that is not a pass$/],
    ["CI that never finishes", { ci: () => ({ state: "pending", runs: ["build"] }) }, /did not finish within 30 min/],
    ["SonarQube with no analysis at all", { sonar: () => none("SonarQube lists no analysis of pull request 3") }, new RegExp(`^${NO_ANALYSIS} of pull request #3 within 30 min: check that automatic analysis is on for the project$`)],
    ["SonarQube that only ever analysed an older commit", { sonar: () => none("is for an older commit", OLD) }, new RegExp(`^${NO_ANALYSIS} of head a{40} within 30 min`)],
    ["an OK gate for another commit", { sonar: () => ({ gate: { status: "OK", commit: OLD }, analysedCommit: OLD, failures: [] }) }, new RegExp(`^${NO_ANALYSIS} of head`)],
  ])("parks on %s", async (_why, script, reason) => {
    const verdict = await judgeHead(deps(script), PULL, HEAD);
    expect(verdict.kind).toBe("park");
    expect(verdict.kind === "park" ? verdict.reason : "").toMatch(reason);
  });

  it("fails on red CI or an ERROR gate, with what failed as data for the Scribe", async () => {
    const red = await judgeHead(
      deps({
        ci: () => ({ state: "failure", runs: ["build (18.x)"], failures: [{ name: "build (18.x)", conclusion: "failure", details: ["1 failing"] }] }),
        sonar: () => ({ gate: { status: "ERROR", commit: HEAD }, analysedCommit: HEAD, failures: ["issue javascript:S1481 at test/x.js:3: Remove this unused variable."] }),
      }),
      PULL,
      HEAD,
    );
    expect(red).toEqual({
      kind: "fail",
      reason: `CI failed for ${HEAD}; quality gate ERROR for ${HEAD}`,
      failures: ['CI check "build (18.x)" ended failure', 'CI "build (18.x)": 1 failing', `SonarQube quality gate ERROR for ${HEAD}`, "SonarQube: issue javascript:S1481 at test/x.js:3: Remove this unused variable."],
      gate: { status: "ERROR", commit: HEAD },
    });
  });

  it("does not wait for SonarQube once CI has failed", async () => {
    const d = deps({ ci: () => ({ state: "failure", runs: ["b"], failures: [] }), sonar: () => none("no analysis yet") });
    expect((await judgeHead(d, PULL, HEAD)).kind).toBe("fail");
    expect(d.clock.slept).toBe(0);
  });
});

describe("runGate", () => {
  const pass = (commit: string): Judgement => ({ kind: "pass", gate: { status: "OK", commit }, ci: { status: "success", commit, runs: ["b"] } });
  const fail: Judgement = { kind: "fail", reason: "CI failed", failures: ["1 failing"] };

  it("passes after one repair, on the repaired head", async () => {
    const repairs: unknown[] = [];
    const result = await runGate({
      head: HEAD,
      round: 1,
      maxRepairs: 2,
      judge: (head) => Promise.resolve(head === HEAD ? fail : pass(head)),
      repair: (round, failures, head) => {
        repairs.push([round, failures, head]);
        return Promise.resolve({ state: "pushed", head: NEXT });
      },
    });
    expect(result).toEqual({ state: "passed", head: NEXT, rounds: 2, gate: { status: "OK", commit: NEXT }, ci: { status: "success", commit: NEXT, runs: ["b"] } });
    expect(repairs).toEqual([[2, ["1 failing"], HEAD]]);
  });

  it("sends failures back at most twice, then parks with the last reason", async () => {
    let repairs = 0;
    const heads = [HEAD, NEXT, OLD];
    const result = await runGate({
      head: HEAD,
      round: 1,
      maxRepairs: 2,
      judge: () => Promise.resolve(fail),
      repair: () => Promise.resolve({ state: "pushed", head: heads[(repairs += 1)] ?? HEAD }),
    });
    expect(repairs).toBe(2);
    expect(result).toEqual({ state: "parked", head: OLD, rounds: 3, reason: "CI failed, after 2 repair rounds" });
  });

  it("parks without repairing what a repair cannot fix, and when a repair parks", async () => {
    const parked = await runGate({ head: HEAD, round: 1, maxRepairs: 2, judge: () => Promise.resolve({ kind: "park", reason: "no CI checks" }), repair: () => Promise.reject(new Error("not called")) });
    expect(parked).toEqual({ state: "parked", head: HEAD, rounds: 1, reason: "no CI checks" });
    const stuck = await runGate({ head: HEAD, round: 1, maxRepairs: 2, judge: () => Promise.resolve(fail), repair: () => Promise.resolve({ state: "parked", reason: "repair round 2 changed nothing" }) });
    expect(stuck).toEqual({ state: "parked", head: HEAD, rounds: 2, reason: "repair round 2 changed nothing" });
  });

  it("after a restart, does not judge a round whose repair had already started", async () => {
    const judged: string[] = [];
    const result = await runGate({
      head: HEAD,
      round: 1,
      maxRepairs: 2,
      repairStarted: (round) => round === 2,
      judge: (head) => {
        judged.push(head);
        return Promise.resolve(pass(head));
      },
      repair: () => Promise.resolve({ state: "pushed", head: NEXT }),
    });
    expect(judged).toEqual([NEXT]);
    expect(result.state).toBe("passed");
  });
});

describe("mergeRefusal: rule 5 once more, right before the merge", () => {
  const checks = { ok: true, checks: { allowedPaths: true, passingRuns: 3, canFail: true }, canFail: [] };
  const changes = { itemId: "core-append", sessionId: "s", baseCommit: OLD, result: "complete", tirionSessionId: "sess_00aa", headCommit: HEAD, changedFiles: ["test/a.js"], model: "m" };
  const passed = { state: "passed", head: HEAD, rounds: 1, gate: { status: "OK", commit: HEAD }, ci: { status: "success", commit: HEAD, runs: ["b"] } };
  const pull = { number: 3, branch: "keeper/core-append", headCommit: HEAD, state: "open" };
  const bag = { gateResult: passed, pull, checks, changes };

  it("allows the merge when every rule holds for the one head", () => {
    expect(mergeRefusal(bag)).toBeUndefined();
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["a gate that did not pass", { gateResult: { state: "parked", head: HEAD, rounds: 1, reason: "x" } }, /gate did not pass/],
    ["failed local checks", { checks: { ok: false, reason: "can-fail" } }, /local checks did not pass/],
    ["checks on another commit", { changes: { ...changes, headCommit: NEXT } }, /local checks ran on c{40}/],
    ["a gate result for another head", { gateResult: { ...passed, head: NEXT } }, /gate judged c{40}/],
    ["green CI for another commit", { gateResult: { ...passed, ci: { ...passed.ci, commit: NEXT } } }, /CI was green for c{40}/],
    ["an OK gate for another commit", { gateResult: { ...passed, gate: { status: "OK", commit: NEXT } } }, /quality gate was OK for c{40}/],
    ["a pull request that is not open", { pull: { ...pull, state: "closed" } }, /no open pull request/],
    ["checks on another commit, with an adoption of a different one", { changes: { ...changes, headCommit: NEXT }, adopted: { from: OLD, to: HEAD } }, /local checks ran on c{40}/],
    ["an adoption of the checked commit by another head", { changes: { ...changes, headCommit: NEXT }, adopted: { from: NEXT, to: OLD } }, /local checks ran on c{40}/],
  ])("refuses %s", (_why, change, reason) => {
    expect(mergeRefusal({ ...bag, ...change })).toMatch(reason);
  });

  it("allows the merge of an adopted head: checks on the commit it was adopted from, gate and CI on the head", () => {
    expect(mergeRefusal({ ...bag, changes: { ...changes, headCommit: NEXT }, adopted: { from: NEXT, to: HEAD } })).toBeUndefined();
  });
});
