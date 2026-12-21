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

function startCrew(runs: string, world: string, killPoint: string) {
  const child = spawn(process.execPath, [CREW, runs, world, killPoint], {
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
