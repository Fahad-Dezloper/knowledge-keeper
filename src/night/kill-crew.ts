/**
 * Kills a running night and its whole crew with SIGKILL, as a power cut would, for the pull-the-plug test
 * and the chaos script.
 *
 *   node src/night/kill-crew.ts <runsDir> <night> [--record-chaos]
 *
 * The night process is the owner of the highest `night.lock.N` that is held, checked by pid and start time.
 * Its process tree and every live run in the process registry (known pids and run-token holders, start time
 * checked) are killed, deepest first. Nothing that does not match on pid and start time is ever killed.
 * It prints the step and item that were interrupted, from `current.json`. With `--record-chaos` it appends
 * `ISO CHAOS <step> <item> kill -9 (pid N)` to night.log and a line to chaos.jsonl, so the resumed night
 * records the crash.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { confineRunsDir } from "../safe-path.ts";
import { writeFlushed } from "../files.ts";
import { findTokenHolders, isSameProcess, listProcesses, processTree, type ProcessIdentity, type ProcessRow } from "../processes.ts";
import { itemIdSchema } from "../schemas.ts";

export interface LockOwner extends ProcessIdentity {
  readonly lockFile: string;
}

/** The owner of the highest numbered lock file, if that file says held. */
export function heldLock(runsDir: string, name = "night.lock"): LockOwner | undefined {
  const numbers = existsSync(runsDir)
    ? readdirSync(runsDir)
        .filter((file) => file.startsWith(`${name}.`) && /^\d+$/.test(file.slice(name.length + 1)))
        .map((file) => Number(file.slice(name.length + 1)))
    : [];
  const highest = Math.max(0, ...numbers);
  if (highest === 0) return undefined;
  const lockFile = join(runsDir, `${name}.${String(highest)}`);
  try {
    const entry = JSON.parse(readFileSync(lockFile, "utf8")) as { state?: string; pid?: number; startedAt?: string };
    return entry.state === "held" && typeof entry.pid === "number" && typeof entry.startedAt === "string" ? { pid: entry.pid, startedAt: entry.startedAt, lockFile } : undefined;
  } catch {
    return undefined;
  }
}

interface LiveRun {
  readonly token: string;
  readonly known: ProcessIdentity[];
}

/** The registry's runs that never ended, read without writing to the registry. */
export function liveRuns(registryPath: string): LiveRun[] {
  if (!existsSync(registryPath)) return [];
  const runs = new Map<string, LiveRun>();
  for (const line of readFileSync(registryPath, "utf8").split("\n")) {
    let record: { type?: string; token?: string; pid?: number; startedAt?: string };
    try {
      record = JSON.parse(line) as typeof record;
    } catch {
      continue;
    }
    if (typeof record.token !== "string") continue;
    if (record.type === "run") runs.set(record.token, { token: record.token, known: [] });
    else if (record.type === "ended") runs.delete(record.token);
    else if (record.type === "process" && typeof record.pid === "number" && typeof record.startedAt === "string") runs.get(record.token)?.known.push({ pid: record.pid, startedAt: record.startedAt });
  }
  return [...runs.values()];
}

/** Every process to kill, deepest first, from one snapshot of the process table. */
export function targets(rows: readonly ProcessRow[], night: ProcessIdentity | undefined, runs: readonly LiveRun[], holders: (token: string) => readonly number[], self: number): ProcessRow[] {
  const roots: ProcessRow[] = [];
  if (night !== undefined) roots.push(...rows.filter((row) => isSameProcess(row, night)));
  for (const run of runs) {
    roots.push(...rows.filter((row) => run.known.some((known) => isSameProcess(known, row))));
    const tokenPids = new Set(holders(run.token));
    roots.push(...rows.filter(({ pid }) => tokenPids.has(pid)));
  }
  const found = new Map<number, ProcessRow>();
  for (const root of roots) for (const row of processTree(rows, root.pid)) if (row.pid !== self) found.set(row.pid, row);
  const depth = (row: ProcessRow): number => {
    const parent = found.get(row.ppid);
    return parent === undefined || parent.pid === row.pid ? 0 : depth(parent) + 1;
  };
  return [...found.values()].sort((a, b) => depth(b) - depth(a));
}

export interface Interrupted {
  readonly step: string;
  readonly item: string;
}

export function readCurrent(nightDir: string): Interrupted {
  try {
    const current = JSON.parse(readFileSync(join(nightDir, "current.json"), "utf8")) as { step?: unknown; item?: unknown };
    return { step: typeof current.step === "string" ? current.step : "-", item: typeof current.item === "string" ? current.item : "-" };
  } catch {
    return { step: "-", item: "-" };
  }
}

export function killCrew(runsDir: string, night: string): { readonly owner: LockOwner | undefined; readonly killed: readonly ProcessIdentity[]; readonly interrupted: Interrupted } {
  const nightDir = join(runsDir, itemIdSchema.parse(night));
  const interrupted = readCurrent(nightDir);
  const lock = heldLock(runsDir);
  const before = listProcesses();
  const owner = lock !== undefined && before.some((row) => isSameProcess(row, lock)) ? lock : undefined;
  const runs = liveRuns(join(runsDir, "processes.jsonl"));
  // A token search sees pids only: a holder counts only if its start time did not change around the search.
  const startOf = new Map(before.map((row) => [row.pid, row.startedAt]));
  const holderCache = new Map<string, readonly number[]>();
  const holders = (token: string): readonly number[] => {
    let found = holderCache.get(token);
    if (found === undefined) {
      found = findTokenHolders(token);
      holderCache.set(token, found);
    }
    return found;
  };
  const after = listProcesses();
  const stable = after.filter((row) => startOf.get(row.pid) === row.startedAt);
  const killed: ProcessIdentity[] = [];
  for (const target of targets(stable, owner, runs, holders, process.pid)) {
    // Look again right before each kill: the pid may belong to someone else by now.
    if (!listProcesses().some((row) => isSameProcess(row, target))) continue;
    try {
      process.kill(target.pid, "SIGKILL");
      killed.push({ pid: target.pid, startedAt: target.startedAt });
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "ESRCH" && code !== "EPERM") throw error;
    }
  }
  return { owner, killed, interrupted };
}

if (process.argv[1] !== undefined && import.meta.filename === process.argv[1]) {
  const [runsArg, nightArg, flag] = process.argv.slice(2);
  const night = itemIdSchema.safeParse(nightArg).data;
  if (runsArg === undefined || night === undefined) {
    console.error("Usage: node src/night/kill-crew.ts <runsDir> <night> [--record-chaos]. The night is a lower-case slug.");
    process.exit(1);
  }
  const runsDir = confineRunsDir(runsArg);
  const { owner, killed, interrupted } = killCrew(runsDir, night);
  const at = new Date().toISOString();
  const pid = owner?.pid ?? 0;
  console.log(`${at} killed ${String(killed.length)} processes with SIGKILL; night pid ${owner === undefined ? "none" : String(pid)}; interrupted step ${interrupted.step} of item ${interrupted.item}`);
  if (flag === "--record-chaos" && owner !== undefined) {
    const nightDir = join(runsDir, night);
    const logPath = join(nightDir, "night.log");
    // The night may have died in the middle of a line: start the chaos line on its own.
    const cut = existsSync(logPath) && !readFileSync(logPath, "utf8").endsWith("\n") && readFileSync(logPath, "utf8") !== "";
    writeFlushed(logPath, `${cut ? "\n" : ""}${at} CHAOS ${interrupted.step} ${interrupted.item} kill -9 (pid ${String(pid)})\n`, "a");
    writeFlushed(join(nightDir, "chaos.jsonl"), `${JSON.stringify({ at, step: interrupted.step, item: interrupted.item, pid })}\n`, "a");
  }
  process.exit(owner === undefined ? 1 : 0);
}
