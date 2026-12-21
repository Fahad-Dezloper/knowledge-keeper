/**
 * The Gatekeeper, SPEC sections 3 and 6. For the pull request's current head commit it checks the files
 * GitHub sees, waits for CI and for SonarQube's quality gate on exactly that commit, and on a failure sends
 * what failed back to the Scribe for another round, at most twice. Anything it cannot judge parks the item:
 * no checks, no analysis, or no answer in time is never a pass.
 *
 * It only reads. Each repair round's write and push go through the workflow's ledgered actions.
 */
import { z } from "zod";
import { isAllowedPath } from "../checks/allowed-paths.ts";
import type { CiPort, CiState, GitHubPort, SonarPort, SonarReading } from "../ports.ts";
import { commitSchema, gateSchema, type Gate } from "../schemas.ts";

export interface GateTiming {
  readonly ciAppearMs: number;
  readonly ciWaitMs: number;
  readonly sonarWaitMs: number;
  readonly pollMs: number;
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface JudgeDeps {
  readonly github: Pick<GitHubPort, "pullRequests" | "pullFiles">;
  readonly ci: CiPort;
  readonly sonar: SonarPort;
  readonly timing: GateTiming;
  readonly clock: Clock;
  /** One line per change in what the Gatekeeper sees, for the run's output. */
  readonly report?: (line: string) => void;
}

const minutes = (ms: number): string => (ms < 60_000 ? `${String(Math.round(ms / 1_000))} s` : `${String(Math.round(ms / 60_000))} min`);

/** The start of the reason SPEC asks for when SonarQube never analyses the pull request. */
export const NO_ANALYSIS = "SonarQube produced no analysis";

export type Judgement =
  | { readonly kind: "pass"; readonly gate: Gate; readonly ci: { readonly status: "success"; readonly commit: string; readonly runs: readonly string[] } }
  /** Failed CI or a failed gate: worth another round. */
  | { readonly kind: "fail"; readonly reason: string; readonly failures: readonly string[]; readonly gate?: Gate }
  /** Nothing another round could fix, or nothing to judge. */
  | { readonly kind: "park"; readonly reason: string; readonly gate?: Gate };

/** Judges one head commit of one pull request. */
export async function judgeHead(deps: JudgeDeps, pull: { readonly number: number; readonly branch: string }, headCommit: string): Promise<Judgement> {
  const { clock, timing } = deps;
  const say = deps.report ?? (() => undefined);
  const started = clock.now();
  const elapsed = (): number => clock.now() - started;
  const pr = `pull request #${String(pull.number)}`;

  // GitHub updates a pull request a moment after a push. Its files count only once it shows this head.
  for (;;) {
    const found = (await deps.github.pullRequests(pull.branch)).find(({ number }) => number === pull.number);
    if (found === undefined) return { kind: "park", reason: `${pr} was not found` };
    if (found.state !== "open") return { kind: "park", reason: `${pr} is ${found.state}, not open` };
    if (found.headCommit === headCommit) break;
    if (elapsed() > timing.ciAppearMs) return { kind: "park", reason: `${pr} still shows head ${found.headCommit}, not ${headCommit}, after ${minutes(elapsed())}` };
    await clock.sleep(timing.pollMs);
  }
  // Rule 2 on what GitHub would merge, apart from the local check.
  const files = await deps.github.pullFiles(pull.number);
  if (files.length === 0) return { kind: "park", reason: `${pr} changes no files` };
  const outside = files.filter((path) => !isAllowedPath(path) || path.split("/").includes(".."));
  if (outside.length > 0) return { kind: "park", reason: `allowed paths: ${pr} changes files outside test/** and docs/why/**: ${outside.slice(0, 10).join(", ")}` };
  say(`${pr} at ${headCommit.slice(0, 12)}: ${String(files.length)} files, all under test/ or docs/why/`);

  let ci: CiState | undefined;
  let ciAppearedAt: number | undefined;
  let sonar: SonarReading | undefined;
  let lastCi = "";
  let lastSonar = "";
  let everAnalysed = false;
  for (;;) {
    if (ci === undefined || ci.state === "none" || ci.state === "pending") {
      ci = await deps.ci.checks(headCommit);
      if (ci.state !== "none") ciAppearedAt ??= clock.now();
      const line = ci.state === "none" ? "no checks yet" : `${ci.state} (${ci.runs.join(", ")})`;
      if (line !== lastCi) say(`CI for ${headCommit.slice(0, 12)}: ${line}`);
      lastCi = line;
    }
    if (sonar?.gate.status !== "OK" && sonar?.gate.status !== "ERROR") {
      sonar = await deps.sonar.gate({ pullRequest: pull.number, headCommit });
      if (sonar.analysedCommit !== undefined) everAnalysed = true;
      // A result that is not for this head is no result.
      if (sonar.gate.status !== "NONE" && (sonar.gate.commit !== headCommit || sonar.analysedCommit !== headCommit)) {
        sonar = { gate: { status: "NONE", commit: headCommit }, note: `a ${sonar.gate.status} result for ${sonar.analysedCommit ?? sonar.gate.commit}, not the head`, failures: [] };
      }
      const line = sonar.gate.status === "NONE" ? `waiting: ${sonar.note ?? "no result yet"}` : sonar.gate.status;
      if (line !== lastSonar) say(`SonarQube for ${headCommit.slice(0, 12)}: ${line}`);
      lastSonar = line;
    }
    const ciFailed = ci.state === "failure";
    const gateFailed = sonar.gate.status === "ERROR";
    if (ciFailed || gateFailed) {
      const failures = [
        ...(ci.state === "failure" ? ci.failures.flatMap(({ name, conclusion, details }) => [`CI check "${name}" ended ${conclusion}`, ...details.map((detail) => `CI "${name}": ${detail}`)]) : []),
        ...(gateFailed ? [`SonarQube quality gate ERROR for ${headCommit}`, ...sonar.failures.map((failure) => `SonarQube: ${failure}`)] : []),
      ];
      const reason = [ciFailed ? `CI failed for ${headCommit}` : "", gateFailed ? `quality gate ERROR for ${headCommit}` : ""].filter(Boolean).join("; ");
      return { kind: "fail", reason, failures, ...(gateFailed ? { gate: sonar.gate } : {}) };
    }
    if (ci.state === "success" && sonar.gate.status === "OK") {
      return { kind: "pass", gate: sonar.gate, ci: { status: "success", commit: headCommit, runs: ci.runs } };
    }
    if (ci.state === "none" && elapsed() > timing.ciAppearMs) {
      return { kind: "park", reason: `no CI checks appeared for ${headCommit} within ${minutes(timing.ciAppearMs)}; that is not a pass` };
    }
    if (ci.state === "pending" && ciAppearedAt !== undefined && clock.now() - ciAppearedAt > timing.ciWaitMs) {
      return { kind: "park", reason: `CI checks for ${headCommit} did not finish within ${minutes(timing.ciWaitMs)}` };
    }
    if (sonar.gate.status === "NONE" && elapsed() > timing.sonarWaitMs) {
      const why = everAnalysed
        ? `of head ${headCommit} within ${minutes(timing.sonarWaitMs)} (${sonar.note ?? "no result"})`
        : `of ${pr} within ${minutes(timing.sonarWaitMs)}: check that automatic analysis is on for the project`;
      return { kind: "park", reason: `${NO_ANALYSIS} ${why}`, gate: sonar.gate };
    }
    await clock.sleep(timing.pollMs);
  }
}

export type RepairResult = { readonly state: "pushed"; readonly head: string } | { readonly state: "parked"; readonly reason: string };

export const gateResultSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("passed"),
    head: commitSchema,
    rounds: z.int().min(1),
    gate: gateSchema.extend({ status: z.literal("OK") }),
    ci: z.strictObject({ status: z.literal("success"), commit: commitSchema, runs: z.array(z.string()) }),
  }),
  z.strictObject({ state: z.literal("parked"), head: commitSchema, rounds: z.int().min(1), reason: z.string().min(1), gate: gateSchema.optional() }),
]);
export type GateResult = z.infer<typeof gateResultSchema>;

export interface GateRun {
  readonly head: string;
  /** The Scribe round that made `head`. */
  readonly round: number;
  readonly maxRepairs: number;
  readonly judge: (head: string) => Promise<Judgement>;
  /** Runs the Scribe's next round on the failures, checks it, and pushes it. */
  readonly repair: (round: number, failures: readonly string[], head: string) => Promise<RepairResult>;
  /**
   * True when an earlier process already started the repair that follows `round`: that round was judged and
   * failed, and the pull request may have moved on, so it is not judged again. The repair's ledgered
   * actions are reused.
   */
  readonly repairStarted?: (nextRound: number) => boolean;
}

/** Judge, repair, judge again: at most `maxRepairs` repairs, then park with the last reason. */
export async function runGate({ head: firstHead, round: firstRound, maxRepairs, judge, repair, repairStarted = () => false }: GateRun): Promise<GateResult> {
  let head = firstHead;
  let round = firstRound;
  for (let repairs = 0; ; repairs += 1) {
    if (repairs < maxRepairs && repairStarted(round + 1)) {
      const next = await repair(round + 1, [], head);
      if (next.state === "parked") return { state: "parked", head, rounds: round + 1, reason: next.reason };
      head = next.head;
      round += 1;
      continue;
    }
    const verdict = await judge(head);
    if (verdict.kind === "pass") return { state: "passed", head, rounds: round, gate: { status: "OK", commit: verdict.gate.commit }, ci: { ...verdict.ci, runs: [...verdict.ci.runs] } };
    const gate = verdict.gate === undefined ? {} : { gate: verdict.gate };
    if (verdict.kind === "park") return { state: "parked", head, rounds: round, reason: verdict.reason, ...gate };
    if (repairs >= maxRepairs) return { state: "parked", head, rounds: round, reason: `${verdict.reason}, after ${String(repairs)} repair rounds`, ...gate };
    const next = await repair(round + 1, verdict.failures, head);
    if (next.state === "parked") return { state: "parked", head, rounds: round + 1, reason: next.reason, ...gate };
    head = next.head;
    round += 1;
  }
}
