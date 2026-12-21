import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFlushed } from "./files.ts";
import { isSameProcess, listProcesses, type ProcessRow } from "./processes.ts";
import { plainName } from "./safe-path.ts";

const entrySchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("held"), pid: z.int().positive(), startedAt: z.string().min(1) }),
  z.strictObject({ state: z.literal("released") }),
]);
type Entry = z.infer<typeof entrySchema>;

export class LockHeldError extends Error {
  override readonly name = "LockHeldError";
}

export interface Lock {
  /** The pid of the dead owner this lock was taken from, if it did not release it. */
  readonly reclaimedFrom: number | undefined;
  release(): void;
}

export type ListProcesses = () => readonly ProcessRow[];

/**
 * Takes a lock made of numbered files, `<name>.<n>`. The highest number says who owns it. Taking over
 * means creating the next number, and only one process can create a given file. Releasing also adds a
 * number. No file is ever deleted: a process that looked a moment ago could otherwise win an old number.
 *
 * An owner is dead when its pid is gone or now belongs to a process with another start time. If the
 * process table cannot be read, this throws and the lock stays with its owner.
 */
export function acquireLock(dir: string, name: string, list: ListProcesses = listProcesses): Lock {
  plainName(name);
  mkdirSync(dir, { recursive: true });
  for (;;) {
    const highest = highestNumber(dir, name);
    const rows = list();
    const self = rows.find(({ pid }) => pid === process.pid);
    if (self === undefined) throw new Error("Could not read this process's own start time");
    let reclaimedFrom: number | undefined;
    if (highest > 0) {
      const entry = readEntry(join(dir, `${name}.${highest}`));
      if (entry.state === "held") {
        if (rows.some((row) => isSameProcess(row, entry))) {
          throw new LockHeldError(`Another copy is running (pid ${entry.pid}, started ${entry.startedAt} UTC)`);
        }
        reclaimedFrom = entry.pid;
      }
    }
    const mine = highest + 1;
    if (!createEntry(dir, name, mine, { state: "held", pid: self.pid, startedAt: self.startedAt })) continue;
    let released = false;
    return {
      reclaimedFrom,
      release: () => {
        if (released) return;
        released = true;
        if (!createEntry(dir, name, mine + 1, { state: "released" })) throw new Error(`Lock ${name} was taken over while it was held`);
      },
    };
  }
}

function highestNumber(dir: string, name: string): number {
  const numbers = readdirSync(dir)
    .filter((file) => file.startsWith(`${name}.`))
    .map((file) => file.slice(name.length + 1))
    .filter((suffix) => /^\d+$/.test(suffix))
    .map(Number);
  return Math.max(0, ...numbers);
}

function readEntry(path: string): Entry {
  try {
    return entrySchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new LockHeldError(`Cannot tell who owns ${path}. Check that no copy is running, then delete that file`);
  }
}

/** Creates the file complete and in one step, or returns false if the number is taken. */
function createEntry(dir: string, name: string, number: number, entry: Entry): boolean {
  const temp = join(dir, `.${name}.${randomUUID()}.tmp`);
  writeFlushed(temp, JSON.stringify(entry), "wx");
  try {
    linkSync(temp, join(dir, `${name}.${number}`));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(temp, { force: true });
  }
}
