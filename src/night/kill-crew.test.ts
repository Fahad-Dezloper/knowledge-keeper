import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProcessRow } from "../processes.ts";
import { heldLock, killCrew, liveRuns, readCurrent, targets } from "./kill-crew.ts";

const LOCK_CHILD = fileURLToPath(new URL("../testing/lock-child.ts", import.meta.url));
const row = (pid: number, ppid: number, startedAt = "Mon Dec 21 01:00:00 2026"): ProcessRow => ({ pid, ppid, pgid: pid, startedAt, command: "node" });

let runs: string;
const children: ChildProcess[] = [];
beforeEach(() => {
  runs = mkdtempSync(join(tmpdir(), "kk-kill-"));
});
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  rmSync(runs, { recursive: true, force: true });
});

describe("heldLock", () => {
  it("reads the owner of the highest numbered lock file only when it says held", () => {
    expect(heldLock(runs)).toBeUndefined();
    expect(heldLock(join(runs, "missing"))).toBeUndefined();
    writeFileSync(join(runs, "night.lock.1"), JSON.stringify({ state: "held", pid: 5, startedAt: "a" }));
    writeFileSync(join(runs, "night.lock.x"), "not a number");
    expect(heldLock(runs)).toEqual({ pid: 5, startedAt: "a", lockFile: join(runs, "night.lock.1") });
    writeFileSync(join(runs, "night.lock.2"), JSON.stringify({ state: "released" }));
    expect(heldLock(runs)).toBeUndefined();
    writeFileSync(join(runs, "night.lock.3"), "{half");
    expect(heldLock(runs)).toBeUndefined();
  });
});

describe("liveRuns", () => {
  it("keeps runs that never ended, with their known processes, and skips broken lines", () => {
    const registry = join(runs, "processes.jsonl");
    expect(liveRuns(registry)).toEqual([]);
    writeFileSync(
      registry,
      [
        { type: "run", token: "a" },
        { type: "process", token: "a", pid: 10, startedAt: "t10" },
        { type: "run", token: "b" },
        { type: "ended", token: "b" },
        { type: "process", token: "b", pid: 11, startedAt: "t11" },
        { type: "process", token: "a", pid: "x" },
        { pid: 12 },
      ]
        .map((line) => JSON.stringify(line))
        .concat("{cut")
        .join("\n"),
    );
    expect(liveRuns(registry)).toEqual([{ token: "a", known: [{ pid: 10, startedAt: "t10" }] }]);
  });
});

describe("targets", () => {
  it("takes the night's tree and every live run's processes, deepest first, never itself or a reused pid", () => {
    const rows = [row(1, 0), row(10, 1), row(11, 10), row(12, 11), row(20, 1), row(21, 20), row(30, 1, "other start"), row(99, 10)];
    const night = { pid: 10, startedAt: rows[1]?.startedAt ?? "" };
    const run = { token: "t", known: [{ pid: 30, startedAt: "the old start" }] };
    const found = targets(rows, night, [run], (token) => (token === "t" ? [21] : []), 99);
    expect(found.map(({ pid }) => pid)).toEqual([12, 11, 10, 21]);
    expect(targets(rows, undefined, [], () => [], 99)).toEqual([]);
  });
});

describe("readCurrent", () => {
  it("names the interrupted step and item, or dashes when it cannot tell", () => {
    mkdirSync(join(runs, "n1"));
    expect(readCurrent(join(runs, "n1"))).toEqual({ step: "-", item: "-" });
    writeFileSync(join(runs, "n1", "current.json"), JSON.stringify({ step: "write", item: "core-append" }));
    expect(readCurrent(join(runs, "n1"))).toEqual({ step: "write", item: "core-append" });
    writeFileSync(join(runs, "n1", "current.json"), JSON.stringify({ step: 3 }));
    expect(readCurrent(join(runs, "n1"))).toEqual({ step: "-", item: "-" });
  });
});

describe("killCrew", () => {
  it("kills the process that holds the night's lock, by pid and start time, and says what it interrupted", async () => {
    const child = spawn(process.execPath, [LOCK_CHILD, runs], { stdio: ["ignore", "pipe", "inherit"] });
    children.push(child);
    const [first] = (await once(child.stdout, "data")) as [Buffer];
    expect(first.toString()).toBe("won\n");
    mkdirSync(join(runs, "n1"));
    writeFileSync(join(runs, "n1", "current.json"), JSON.stringify({ step: "gate", item: "core-append" }));
    const exited = once(child, "exit");
    const { owner, killed, interrupted } = killCrew(runs, "n1");
    expect(owner?.pid).toBe(child.pid);
    expect(killed.map(({ pid }) => pid)).toEqual([child.pid]);
    expect(interrupted).toEqual({ step: "gate", item: "core-append" });
    expect(await exited).toEqual([null, "SIGKILL"]);
  });

  it("kills nothing when the lock's owner is gone, and refuses a night name that is a path", () => {
    writeFileSync(join(runs, "night.lock.1"), JSON.stringify({ state: "held", pid: 999_999, startedAt: "Mon Dec 21 01:00:00 2026" }));
    expect(killCrew(runs, "n1")).toEqual({ owner: undefined, killed: [], interrupted: { step: "-", item: "-" } });
    expect(() => killCrew(runs, "../n1")).toThrow();
  });
});
