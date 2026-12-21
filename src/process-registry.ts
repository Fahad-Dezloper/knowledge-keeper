import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { z } from "zod";
import { JsonlLog } from "./jsonl-log.ts";
import {
  findTokenHolders,
  isSameProcess,
  listProcesses,
  processTree,
  RUN_TOKEN_VARIABLE,
  type ProcessIdentity,
  type ProcessRow,
} from "./processes.ts";
import { createRedactor } from "./redact.ts";
import { itemIdSchema } from "./schemas.ts";

const at = z.iso.datetime();
const token = z.uuid();
const recordSchema = z.discriminatedUnion("type", [
  /** Written before anything is started, so a crash before the first pid is known still leaves the token. */
  z.strictObject({ type: z.literal("run"), at, token, itemId: itemIdSchema }),
  z.strictObject({
    type: z.literal("process"),
    at,
    token,
    itemId: itemIdSchema,
    pid: z.int().positive(),
    startedAt: z.string().min(1),
    program: z.string(),
  }),
  z.strictObject({ type: z.literal("ended"), at, token }),
]);
type RegistryRecord = z.infer<typeof recordSchema>;

/** How the registry sees and stops processes. Tests replace it. */
export interface ProcessControl {
  list(): readonly ProcessRow[];
  tokenHolders(token: string): readonly number[];
  kill(pid: number): void;
}

const systemControl: ProcessControl = {
  list: listProcesses,
  tokenHolders: findTokenHolders,
  kill: (pid) => {
    process.kill(pid, "SIGKILL");
  },
};

export class LeftoverProcessError extends Error {
  override readonly name = "LeftoverProcessError";
}

export interface StoppedRun {
  readonly itemId: string;
  readonly stopped: readonly ProcessIdentity[];
}

export interface ProcessRegistryOptions {
  readonly control?: ProcessControl;
  /** How often `track` records the process tree. */
  readonly recordEveryMs?: number;
  /** How long to keep trying to stop a process before giving up on the night. */
  readonly stopWithinMs?: number;
}

interface Run {
  readonly itemId: string;
  readonly known: ProcessIdentity[];
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const now = (): string => new Date().toISOString();

/**
 * Remembers every process the crew starts, so a restart can stop what a dead crew left running.
 *
 * Tirion, its Claude processes and its shell commands each lead their own process group, so killing a
 * group is not enough. A run is found again in two ways: by the pids and start times recorded while it
 * ran, and by a token in the environment, which `tirion` shows but its Claude processes do not.
 *
 * Known gap: a process that starts and loses its parent between two recordings, and does not show the
 * token, is missed.
 */
export class ProcessRegistry {
  readonly #log: JsonlLog<RegistryRecord>;
  readonly #runs = new Map<string, Run>();
  readonly #control: ProcessControl;
  readonly #recordEveryMs: number;
  readonly #stopWithinMs: number;

  constructor(path: string, { control = systemControl, recordEveryMs = 250, stopWithinMs = 10_000 }: ProcessRegistryOptions = {}) {
    mkdirSync(dirname(path), { recursive: true });
    this.#control = control;
    this.#recordEveryMs = recordEveryMs;
    this.#stopWithinMs = stopWithinMs;
    this.#log = new JsonlLog(path, recordSchema, createRedactor([]));
    for (const record of this.#log.initialRecords) this.#apply(record);
  }

  #apply(record: RegistryRecord): void {
    if (record.type === "run") this.#runs.set(record.token, { itemId: record.itemId, known: [] });
    else if (record.type === "ended") this.#runs.delete(record.token);
    else this.#runs.get(record.token)?.known.push({ pid: record.pid, startedAt: record.startedAt });
  }

  #append(record: RegistryRecord): void {
    this.#apply(this.#log.append(record));
  }

  /**
   * Runs `work`, which must pass `env` to whatever it starts. Records the process tree meanwhile, and
   * returns only when nothing from this run is left, however `work` ended.
   */
  async track<T>(itemId: string, work: (env: Readonly<Record<string, string>>) => Promise<T>): Promise<T> {
    const runToken = randomUUID();
    this.#append({ type: "run", at: now(), token: runToken, itemId });
    const timer = setInterval(() => {
      try {
        this.#observe(runToken);
      } catch {
        // One missed look. The next one, or the search in #stop, sees the same processes.
      }
    }, this.#recordEveryMs);
    try {
      return await work({ [RUN_TOKEN_VARIABLE]: runToken });
    } finally {
      clearInterval(timer);
      await this.#stop(runToken);
    }
  }

  /** Stops everything earlier crews left running. Throws if something cannot be stopped. */
  async stopLeftovers(): Promise<readonly StoppedRun[]> {
    const stopped: StoppedRun[] = [];
    for (const [runToken, { itemId }] of [...this.#runs]) {
      stopped.push({ itemId, stopped: await this.#stop(runToken) });
    }
    return stopped;
  }

  /** Finds this run's live processes, records the new ones, and returns them with the deepest first. */
  #observe(runToken: string): readonly ProcessRow[] {
    const run = this.#runs.get(runToken);
    if (run === undefined) return [];
    // The token search knows pids only. Listing before and after it shows if a pid changed hands meanwhile.
    const before = new Map(this.#control.list().map((row) => [row.pid, row.startedAt]));
    const holders = new Set(this.#control.tokenHolders(runToken));
    const rows = this.#control.list().filter(({ pid }) => pid !== process.pid);
    const holdsToken = ({ pid, startedAt }: ProcessRow): boolean => holders.has(pid) && (before.get(pid) ?? startedAt) === startedAt;
    const roots = rows.filter((row) => holdsToken(row) || run.known.some((known) => isSameProcess(known, row)));
    const found = new Map(roots.flatMap((root) => processTree(rows, root.pid)).map((row) => [row.pid, row]));
    for (const row of found.values()) {
      if (run.known.some((known) => isSameProcess(known, row))) continue;
      const { pid, startedAt, command } = row;
      this.#append({ type: "process", at: now(), token: runToken, itemId: run.itemId, pid, startedAt, program: basename(command) });
    }
    const depth = (row: ProcessRow): number => {
      const parent = found.get(row.ppid);
      return parent === undefined ? 0 : depth(parent) + 1;
    };
    return [...found.values()].sort((a, b) => depth(b) - depth(a));
  }

  async #stop(runToken: string): Promise<readonly ProcessIdentity[]> {
    const stopped: ProcessIdentity[] = [];
    const deadline = Date.now() + this.#stopWithinMs;
    for (;;) {
      const alive = this.#observe(runToken);
      if (alive.length === 0) break;
      if (Date.now() > deadline) {
        throw new LeftoverProcessError(`Could not stop ${alive.map(({ pid, command }) => `${basename(command)} (pid ${pid})`).join(", ")}`);
      }
      for (const target of alive) {
        // Look again right before the kill: the pid may have been given to an unrelated process.
        if (!this.#control.list().some((row) => isSameProcess(row, target))) continue;
        try {
          this.#control.kill(target.pid);
          if (!stopped.some((known) => isSameProcess(known, target))) stopped.push({ pid: target.pid, startedAt: target.startedAt });
        } catch (error) {
          const { code } = error as NodeJS.ErrnoException;
          if (code !== "ESRCH" && code !== "EPERM") throw error;
        }
      }
      await sleep(50);
    }
    this.#append({ type: "ended", at: now(), token: runToken });
    return stopped;
  }
}
