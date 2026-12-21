import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LeftoverProcessError, ProcessRegistry, type ProcessControl } from "./process-registry.ts";
import { isAlive, listProcesses, type ProcessRow } from "./processes.ts";

const TOKEN = "0f8fad5b-d9cb-469f-a165-70867728950e";
const AT = "2026-12-21T00:00:00.000Z";
const IDLE = "setInterval(() => undefined, 1000)";
/** Starts a child in its own process group without our token, as Tirion does with Claude, and prints its pid. */
const PARENT = `
const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(IDLE)}], { detached: true, stdio: "ignore", env: {} });
console.log(child.pid);
${IDLE}`;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: string, ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await sleep(20);
  }
}

describe("process registry", () => {
  let dir: string;
  let path: string;
  let pids: number[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kk-registry-"));
    path = join(dir, "processes.jsonl");
    pids = [];
  });
  afterEach(() => {
    for (const pid of pids) if (isAlive(pid)) process.kill(pid, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  const start = (env: Readonly<Record<string, string>>, script = IDLE): number => {
    const child = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore", env });
    if (child.pid === undefined) throw new Error("did not start");
    pids.push(child.pid);
    return child.pid;
  };
  const startFamily = async (env: Readonly<Record<string, string>>): Promise<{ parent: number; child: number }> => {
    const process_ = spawn(process.execPath, ["-e", PARENT], { detached: true, stdio: ["ignore", "pipe", "ignore"], env });
    const child = await new Promise<number>((resolve) => {
      process_.stdout.once("data", (data: Buffer) => {
        resolve(Number(data.toString()));
      });
    });
    if (process_.pid === undefined) throw new Error("did not start");
    pids.push(process_.pid, child);
    return { parent: process_.pid, child };
  };
  const write = (...records: object[]): void => {
    writeFileSync(path, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  };
  const run = { type: "run", at: AT, token: TOKEN, itemId: "core" };
  const recorded = (pid: number, startedAt: string) => ({ type: "process", at: AT, token: TOKEN, itemId: "core", pid, startedAt, program: "node" });
  const identity = (pid: number): string => {
    const row = listProcesses().find((candidate) => candidate.pid === pid);
    if (row === undefined) throw new Error(`pid ${pid} is not running`);
    return row.startedAt;
  };

  it("stops a whole tree across process groups when the work ends, whether it succeeds or throws", async () => {
    const registry = new ProcessRegistry(path);
    const family = await registry.track("core", startFamily);
    expect([isAlive(family.parent), isAlive(family.child)]).toEqual([false, false]);

    const failed = registry.track("core", async (env) => {
      await startFamily(env);
      throw new Error("timed out");
    });
    await expect(failed).rejects.toThrow("timed out");
    expect(pids.filter(isAlive)).toEqual([]);
    expect(await new ProcessRegistry(path).stopLeftovers()).toEqual([]);
  });

  it("stops a child whose parent already died, because it was recorded while the parent lived", async () => {
    const registry = new ProcessRegistry(path, { recordEveryMs: 50 });
    const child = await registry.track("core", async (env) => {
      const family = await startFamily(env);
      await until("the child is recorded", () => readFileSync(path, "utf8").includes(`"pid":${family.child},`));
      process.kill(family.parent, "SIGKILL");
      await until("the parent is gone", () => !isAlive(family.parent));
      expect(isAlive(family.child)).toBe(true);
      return family.child;
    });
    expect(isAlive(child)).toBe(false);
  });

  it("after a restart, finds a run that crashed before any pid was recorded", async () => {
    write(run);
    const family = await startFamily({ KEEPER_RUN_TOKEN: TOKEN });
    const bystander = start({ KEEPER_RUN_TOKEN: "another-run" });
    const [stopped] = await new ProcessRegistry(path).stopLeftovers();
    expect(stopped?.itemId).toBe("core");
    // Children first.
    expect(stopped?.stopped.map(({ pid }) => pid)).toEqual([family.child, family.parent]);
    expect(isAlive(bystander)).toBe(true);
  });

  it("never kills an unrelated process that was given a recorded pid", async () => {
    const unrelated = start({});
    const leftover = start({});
    await until("both are listed", () => [unrelated, leftover].every((pid) => listProcesses().some((row) => row.pid === pid)));
    write(run, recorded(unrelated, "Mon Dec 21 00:00:00 2020"), recorded(leftover, identity(leftover)));
    const [stopped] = await new ProcessRegistry(path).stopLeftovers();
    expect(stopped?.stopped.map(({ pid }) => pid)).toEqual([leftover]);
    expect(isAlive(unrelated)).toBe(true);
  });

  describe("with a made-up process table", () => {
    const row = (pid: number, startedAt = "then", ppid = 1): ProcessRow => ({ pid, ppid, pgid: pid, startedAt, command: "/bin/x" });
    const registry = (control: ProcessControl): ProcessRegistry => new ProcessRegistry(path, { control, stopWithinMs: 120 });

    it("looks again right before each kill", async () => {
      write(run, recorded(7, "then"));
      const killed: number[] = [];
      let looks = 0;
      // Looks one and two find the leftover. By the third, right before the kill, pid 7 is someone else.
      const list = (): ProcessRow[] => [row(7, (looks += 1) > 2 ? "now" : "then")];
      await registry({ list, tokenHolders: () => [], kill: (pid) => killed.push(pid) }).stopLeftovers();
      expect(killed).toEqual([]);
    });

    it("does not trust a token match if the pid changed hands during the search", async () => {
      write(run);
      const killed: number[] = [];
      let looks = 0;
      const list = (): ProcessRow[] => [row(7, (looks += 1) > 1 ? "now" : "then")];
      const tokenHolders = (): number[] => (looks === 1 ? [7] : []);
      await registry({ list, tokenHolders, kill: (pid) => killed.push(pid) }).stopLeftovers();
      expect(killed).toEqual([]);
    });

    it("gives up loudly when a process cannot be stopped, and still knows it after a restart", async () => {
      write(run, recorded(7, "then"));
      const control: ProcessControl = {
        list: () => [row(7)],
        tokenHolders: () => [],
        kill: () => {
          throw Object.assign(new Error("no"), { code: "EPERM" });
        },
      };
      await expect(registry(control).stopLeftovers()).rejects.toThrow(LeftoverProcessError);
      await expect(registry(control).stopLeftovers()).rejects.toThrow("x (pid 7)");
    });

    it("does not claim success when the process table cannot be read", async () => {
      write(run, recorded(7, "then"));
      const list = (): ProcessRow[] => {
        throw new Error("ps failed");
      };
      await expect(registry({ list, tokenHolders: () => [], kill: () => undefined }).stopLeftovers()).rejects.toThrow("ps failed");
    });
  });
});
