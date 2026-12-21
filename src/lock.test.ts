import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock, LockHeldError } from "./lock.ts";
import type { ProcessRow } from "./processes.ts";

const CHILD = fileURLToPath(new URL("./testing/lock-child.ts", import.meta.url));
const row = (pid: number, startedAt: string): ProcessRow => ({ pid, ppid: 1, pgid: pid, startedAt, command: "node" });
const SELF = row(process.pid, "Mon Dec 21 01:00:00 2026");

describe("lock", () => {
  let dir: string;
  const take = (...others: ProcessRow[]) => acquireLock(dir, "night.lock", () => [SELF, ...others]);
  const heldBy = (number: number, pid: number, startedAt: string): void => {
    writeFileSync(join(dir, `night.lock.${number}`), JSON.stringify({ state: "held", pid, startedAt }));
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kk-lock-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("refuses a lock name with a path in it", () => {
    expect(() => acquireLock(dir, "../night.lock", () => [SELF])).toThrow(/Not a plain name/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("stops a second copy until the first releases", () => {
    const lock = take();
    expect(lock.reclaimedFrom).toBeUndefined();
    expect(() => take()).toThrow(LockHeldError);
    lock.release();
    lock.release();
    expect(take().reclaimedFrom).toBeUndefined();
    expect(readdirSync(dir).sort()).toEqual(["night.lock.1", "night.lock.2", "night.lock.3"]);
  });

  it("respects a live owner and reclaims a dead one", () => {
    heldBy(9, 4242, "Mon Dec 21 00:00:00 2026");
    heldBy(10, 4243, "Mon Dec 21 00:00:01 2026");
    expect(() => take(row(4243, "Mon Dec 21 00:00:01 2026"))).toThrow("pid 4243");
    expect(take(row(4242, "Mon Dec 21 00:00:00 2026")).reclaimedFrom).toBe(4243);
  });

  it("reclaims when the owner's pid now belongs to another process", () => {
    heldBy(1, 4242, "Mon Dec 21 00:00:00 2026");
    expect(take(row(4242, "Mon Dec 21 00:30:00 2026")).reclaimedFrom).toBe(4242);
  });

  it("does not take the lock when it cannot tell", () => {
    heldBy(1, 4242, "Mon Dec 21 00:00:00 2026");
    expect(() =>
      acquireLock(dir, "night.lock", () => {
        throw new Error("ps failed");
      }),
    ).toThrow("ps failed");
    writeFileSync(join(dir, "night.lock.2"), "");
    expect(() => take()).toThrow(LockHeldError);
    expect(readdirSync(dir)).toHaveLength(2);
  });

  it("has one winner when real processes reclaim together, round after round", async () => {
    heldBy(1, 999_999_999, "Mon Dec 21 00:00:00 2026");
    let children: ChildProcess[] = [];
    try {
      for (let round = 0; round < 3; round += 1) {
        children = Array.from({ length: 6 }, () => spawn(process.execPath, [CHILD, dir], { stdio: ["ignore", "pipe", "inherit"] }));
        const answers = await Promise.all(
          children.map(async (child) => {
            if (child.stdout === null) throw new Error("no output");
            const [data] = (await once(child.stdout, "data")) as [Buffer];
            return data.toString().trim();
          }),
        );
        expect(answers.filter((answer) => answer === "won")).toHaveLength(1);
        expect(answers.filter((answer) => answer === "held")).toHaveLength(5);
        const exits = children.map((child) => once(child, "exit"));
        for (const child of children) child.kill("SIGKILL");
        await Promise.all(exits);
      }
    } finally {
      for (const child of children) child.kill("SIGKILL");
    }
  });
});
