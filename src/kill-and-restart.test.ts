import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readLedger } from "./ledger.ts";
import type { Night } from "./night.ts";
import { isAlive } from "./processes.ts";
import { countEffects, readEffects } from "./testing/effects.ts";
import { readCalls } from "./testing/fakes.ts";
import { readJsonLines } from "./testing/jsonl.ts";

const CREW = fileURLToPath(new URL("./testing/crew-child.ts", import.meta.url));
const STEPS = ["select", "investigate", "verify", "write", "check", "publish", "gate", "merge", "record"];

/** Where the crew dies, and the step that must therefore run again. `end` is after the work, before its checkpoint. */
const KILLS: readonly (readonly [point: string, step: string])[] = [
  ...STEPS.flatMap((step) => [[`${step}:start`, step] as const, [`${step}:end`, step] as const]),
  // After the intent is on disk, and after the action but before its done.
  ["investigate:before", "investigate"],
  ["investigate:middle", "investigate"],
  ["investigate:after", "investigate"],
  ["tirion:before", "write"],
  ["tirion:middle", "write"],
  ["tirion:after", "write"],
  ["push:before", "publish"],
  ["push:after", "publish"],
  ["open-pr:before", "publish"],
  ["open-pr:after", "publish"],
  ["merge:before", "merge"],
  ["merge:after", "merge"],
  // Inside the Gatekeeper, while it reads the pull request's files, CI and SonarQube.
  ["gate:files", "gate"],
  ["ci:poll", "gate"],
  ["sonar:poll", "gate"],
  // Inside the code-run checks: between the test runs and the can-fail check.
  ["check:runs", "check"],
  ["check:can-fail", "check"],
];
/** Where the models were already called when the crew died without a done record, so they are called again. */
const MODEL_AGAIN = new Set(["investigate:middle", "investigate:after"]);
const CHECKS_AGAIN = new Set(["check:runs", "check:can-fail", "check:end"]);
const OBSERVED: Readonly<Record<string, string>> = {
  "tirion:after": "write",
  "push:after": "push",
  "open-pr:after": "open-pr",
  "merge:after": "merge",
};

function startCrew(runs: string, world: string, killPoint: string, scenario = "green") {
  const child = spawn(process.execPath, [CREW, runs, world, killPoint, scenario], {
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => {
      resolve({ code, signal });
    });
  });
  return { child, exited };
}

const allText = (dir: string): string =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
    .join("\n");

describe("a crew killed with SIGKILL and started again with the same command", () => {
  it.concurrent.each(KILLS)("at %s repeats only %s and nothing outside", async (point, killedStep) => {
    const dir = mkdtempSync(join(tmpdir(), "kk-kill-"));
    const runs = join(dir, "runs");
    const world = join(dir, "world");
    mkdirSync(world);
    const pids = (): number[] => readJsonLines(join(world, "pids.jsonl")) as number[];
    try {
      const first = startCrew(runs, world, point);
      while (!existsSync(join(world, "reached"))) {
        if (first.child.exitCode !== null) throw new Error(`The crew ended before it reached ${point}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const orphans = pids().filter(isAlive);
      first.child.kill("SIGKILL");
      expect((await first.exited).signal).toBe("SIGKILL");

      expect(await startCrew(runs, world, point).exited).toEqual({ code: 0, signal: null });

      // Nothing outside happened twice.
      expect(readCalls(world).map(({ kind }) => kind)).toEqual(["push", "open-pr", "merge"]);
      const sessions = readdirSync(join(world, "sessions"));
      expect(sessions).toEqual(["keeper-core-append-1.json"]);
      const { turns } = JSON.parse(readFileSync(join(world, "sessions", sessions[0] ?? ""), "utf8")) as { turns: unknown[] };
      expect(turns).toHaveLength(point === "tirion:middle" ? 2 : 1);

      // Only the step that was running ran again.
      const effects = readEffects(world);
      expect(STEPS.map((step) => [step, countEffects(effects, step, "started")])).toEqual(STEPS.map((step) => [step, step === killedStep ? 2 : 1]));
      // A finished investigation is reused from the ledger, even when its step runs again: the models are not paid twice.
      expect(countEffects(effects, "model", "started")).toBe(MODEL_AGAIN.has(point) ? 2 : 1);
      expect(countEffects(effects, "model", "finished")).toBe(point === "investigate:after" ? 2 : 1);
      // The checks run again only when the crew died after they had started.
      expect(countEffects(effects, "checks", "started")).toBe(CHECKS_AGAIN.has(point) ? 2 : 1);

      // The ledger closes every intent once, and says which ones the restart found already done.
      const ledger = readLedger(join(runs, "test-night", "ledger.jsonl"));
      const intents = ledger.flatMap((record) => (record.type === "intent" ? [record] : []));
      const dones = ledger.flatMap((record) => (record.type === "done" ? [record] : []));
      expect(intents.map(({ action }) => action)).toEqual(["investigate", "write", "push", "open-pr", "merge"]);
      expect(dones.map(({ id }) => id)).toEqual(intents.map(({ id }) => id));
      const observed = intents.filter(({ id }) => dones.some((done) => done.id === id && done.how === "observed"));
      expect(observed.map(({ action }) => action)).toEqual(point in OBSERVED ? [OBSERVED[point]] : []);
      expect(ledger.filter(({ type }) => type === "verdict")).toHaveLength(1);

      // Tirion and its helper were still running after the kill, and the restart stopped both.
      const [, recovery] = readJsonLines(join(world, "recovery.jsonl")) as Night["recovery"][];
      expect(recovery?.reclaimedFrom).toBe(first.child.pid);
      const stopped = recovery?.stopped.flatMap((run) => run.stopped.map(({ pid }) => pid)) ?? [];
      expect(orphans).toHaveLength(point === "tirion:middle" ? 2 : 0);
      expect([...stopped].sort()).toEqual([...orphans].sort());
      expect(pids().filter(isAlive)).toEqual([]);

      // Once finished, the same command changes nothing.
      const before = allText(world).length;
      expect((await startCrew(runs, world, point).exited).code).toBe(0);
      expect(readCalls(world)).toHaveLength(3);
      expect(readEffects(world)).toHaveLength(effects.length);
      expect(allText(world).length).toBeGreaterThan(before); // It did run, and noted its recovery.

      expect(allText(runs)).toContain("[redacted]");
      expect(allText(runs)).not.toContain("planted-secret");
    } finally {
      for (const pid of pids()) if (isAlive(pid)) process.kill(pid, "SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
    // About 4 s each normally. One run on a busy machine averaged 89 s, and the 60 s default cut it off.
  }, 300_000);
});

/** Kills inside the Gatekeeper's repair round: CI fails on the first head, the Scribe runs round 2, and it merges. */
const REPAIR_KILLS: readonly (readonly [point: string, step: string])[] = [
  ["repair:tirion:before", "gate"],
  ["repair:tirion:middle", "gate"],
  ["repair:tirion:after", "gate"],
  ["repair:checks", "gate"],
  ["repair:push:before", "gate"],
  ["repair:push:after", "gate"],
  ["gate:end", "gate"],
  ["merge:after", "merge"],
];
const REPAIR_OBSERVED: Readonly<Record<string, string>> = { "repair:tirion:after": "write", "repair:push:after": "push", "merge:after": "merge" };
/** The repair round's checks run again only when the crew died after they had started. */
const REPAIR_CHECKS_AGAIN = new Set(["repair:checks", "repair:push:before", "repair:push:after", "gate:end"]);

async function runToKill(runs: string, world: string, point: string, scenario: string): Promise<number[]> {
  const first = startCrew(runs, world, point, scenario);
  while (!existsSync(join(world, "reached"))) {
    if (first.child.exitCode !== null) throw new Error(`The crew ended before it reached ${point}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const orphans = (readJsonLines(join(world, "pids.jsonl")) as number[]).filter(isAlive);
  first.child.kill("SIGKILL");
  expect((await first.exited).signal).toBe("SIGKILL");
  return orphans;
}

function scratch(): { dir: string; runs: string; world: string } {
  const dir = mkdtempSync(join(tmpdir(), "kk-kill-"));
  const world = join(dir, "world");
  mkdirSync(world);
  return { dir, runs: join(dir, "runs"), world };
}

function cleanUp(dir: string, world: string): void {
  for (const pid of readJsonLines(join(world, "pids.jsonl")) as number[]) if (isAlive(pid)) process.kill(pid, "SIGKILL");
  rmSync(dir, { recursive: true, force: true });
}

describe("a crew killed during the Gatekeeper's repair round", () => {
  it.concurrent.each(REPAIR_KILLS)("at %s repeats only %s and no push, pull request, merge or Scribe round", async (point, killedStep) => {
    const { dir, runs, world } = scratch();
    try {
      const orphans = await runToKill(runs, world, point, "repair");
      expect(await startCrew(runs, world, point, "repair").exited).toEqual({ code: 0, signal: null });

      expect(readCalls(world).map(({ kind }) => kind)).toEqual(["push", "open-pr", "push", "merge"]);
      expect(readdirSync(join(world, "sessions")).sort()).toEqual(["keeper-core-append-1.json", "keeper-core-append-2.json"]);
      const { turns } = JSON.parse(readFileSync(join(world, "sessions", "keeper-core-append-2.json"), "utf8")) as { turns: unknown[] };
      expect(turns).toHaveLength(point === "repair:tirion:middle" ? 2 : 1);

      const effects = readEffects(world);
      expect(STEPS.map((step) => [step, countEffects(effects, step, "started")])).toEqual(STEPS.map((step) => [step, step === killedStep ? 2 : 1]));
      expect(countEffects(effects, "checks", "started")).toBe(1);
      expect(countEffects(effects, "repair-checks", "started")).toBe(REPAIR_CHECKS_AGAIN.has(point) ? 2 : 1);

      const ledger = readLedger(join(runs, "test-night", "ledger.jsonl"));
      const intents = ledger.flatMap((record) => (record.type === "intent" ? [record] : []));
      const dones = ledger.flatMap((record) => (record.type === "done" ? [record] : []));
      expect(intents.map(({ action }) => action)).toEqual(["investigate", "write", "push", "open-pr", "write", "push", "merge"]);
      expect(dones.map(({ id }) => id)).toEqual(intents.map(({ id }) => id));
      const observed = intents.filter(({ id }) => dones.some((done) => done.id === id && done.how === "observed"));
      expect(observed.map(({ id }) => id)).toEqual(point in REPAIR_OBSERVED ? [intents.filter(({ action }) => action === REPAIR_OBSERVED[point]).at(-1)?.id] : []);
      const verdicts = ledger.flatMap((record) => (record.type === "verdict" ? [record.verdict] : []));
      expect(verdicts).toHaveLength(1);
      expect(verdicts[0]).toMatchObject({ outcome: "merged", rounds: 2 });

      expect(orphans).toHaveLength(point === "repair:tirion:middle" ? 2 : 0);
      expect((readJsonLines(join(world, "pids.jsonl")) as number[]).filter(isAlive)).toEqual([]);

      expect((await startCrew(runs, world, point, "repair").exited).code).toBe(0);
      expect(readCalls(world)).toHaveLength(4);
    } finally {
      cleanUp(dir, world);
    }
  }, 300_000);
});

describe("the Gatekeeper parks instead of merging", () => {
  it.concurrent.each<[scenario: string, calls: string[], sessions: number, reason: RegExp, killPoint: string]>([
    ["ci-red", ["push", "open-pr", "push", "push"], 3, /^CI failed for [0-9a-f]{40}, after 2 repair rounds$/, "repair:push:after"],
    ["sonar-none", ["push", "open-pr"], 1, /^SonarQube produced no analysis of pull request #1 within 0 s: check that automatic analysis is on for the project$/, "sonar:poll"],
    ["outside", ["push", "open-pr"], 1, /^allowed paths: pull request #1 changes files outside test\/\*\* and docs\/why\/\*\*: README\.md$/, "gate:files"],
  ])("when the scenario is %s, even after a kill, and never merges", async (scenario, calls, sessions, reason, killPoint) => {
    const { dir, runs, world } = scratch();
    try {
      await runToKill(runs, world, killPoint, scenario);
      expect(await startCrew(runs, world, killPoint, scenario).exited).toEqual({ code: 0, signal: null });
      expect(readCalls(world).map(({ kind }) => kind)).toEqual(calls);
      expect(readdirSync(join(world, "sessions"))).toHaveLength(sessions);
      const ledger = readLedger(join(runs, "test-night", "ledger.jsonl"));
      expect(ledger.filter((record) => record.type === "intent" && record.action === "merge")).toEqual([]);
      const verdicts = ledger.flatMap((record) => (record.type === "verdict" ? [record.verdict] : []));
      expect(verdicts).toHaveLength(1);
      expect(verdicts[0]).toMatchObject({ outcome: "parked", pullRequest: 1, rounds: sessions });
      expect(verdicts[0] && "reason" in verdicts[0] ? verdicts[0].reason : "").toMatch(reason);
      expect((await startCrew(runs, world, killPoint, scenario).exited).code).toBe(0);
      expect(readCalls(world)).toHaveLength(calls.length);
    } finally {
      cleanUp(dir, world);
    }
  }, 300_000);
});
