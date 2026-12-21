import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { words } from "./text.ts";

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  /** Start time in UTC with whole seconds, as `ps` prints it. With the pid it names one process. */
  readonly startedAt: string;
  readonly command: string;
}

export type ProcessIdentity = Pick<ProcessRow, "pid" | "startedAt">;

export const RUN_TOKEN_VARIABLE = "KEEPER_RUN_TOKEN";

/** Reads `pid ppid pgid stat lstart comm`. Zombies are left out: they have ended and cannot be killed. */
export function parseProcessTable(text: string): ProcessRow[] {
  return text.split("\n").flatMap((line) => {
    // pid ppid pgid stat, the five words of lstart, then the command, which may hold spaces.
    const fields = words(line, 10);
    const command = fields[9];
    if (command === undefined) return [];
    const [pid, ppid, pgid, stat, day, month, date, time, year] = fields.map(({ text }) => text);
    const shapes: readonly [string | undefined, RegExp][] = [
      [pid, /^\d+$/],
      [ppid, /^\d+$/],
      [pgid, /^\d+$/],
      [day, /^\w{3}$/],
      [month, /^\w{3}$/],
      [date, /^\d+$/],
      [time, /^[\d:]{8}$/],
      [year, /^\d{4}$/],
    ];
    if (!shapes.every(([text, shape]) => text !== undefined && shape.test(text))) return [];
    if (stat === undefined || stat.startsWith("Z")) return [];
    return [
      {
        pid: Number(pid),
        ppid: Number(ppid),
        pgid: Number(pgid),
        startedAt: [day, month, date, time, year].join(" "),
        command: line.slice(command.start).trim(),
      },
    ];
  });
}

/** `ps` gets its own small environment: a fixed time zone, and never our run token. */
const ps = (...args: string[]): string =>
  execFileSync("/bin/ps", args, {
    encoding: "utf8",
    env: { TZ: "UTC", LC_ALL: "C" },
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });

export const listProcesses = (): ProcessRow[] =>
  parseProcessTable(ps("-axo", "pid=,ppid=,pgid=,stat=,lstart=,comm="));

/** `root` and everything below it, parents before children, from one snapshot of the process table. */
export function processTree(rows: readonly ProcessRow[], root: number): ProcessRow[] {
  const tree = rows.filter((row) => row.pid === root);
  for (const parent of tree) {
    tree.push(...rows.filter((row) => row.ppid === parent.pid && !tree.includes(row)));
  }
  return tree;
}

export const isSameProcess = (a: ProcessIdentity, b: ProcessIdentity): boolean =>
  a.pid === b.pid && a.startedAt === b.startedAt;

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The pids in `ps -E` output whose environment holds the token. The text holds secrets, so only pids leave here. */
export function parseTokenHolders(text: string, token: string): number[] {
  const entry = `${RUN_TOKEN_VARIABLE}=${token}`;
  return text.split("\n").flatMap((line) => {
    const pid = /^\s*(\d+)\s/.exec(line)?.[1];
    return pid !== undefined && line.split(" ").includes(entry) ? [Number(pid)] : [];
  });
}

/** Linux: the same question asked of `/proc/<pid>/environ`. */
export function tokenHoldersInProc(token: string, proc = "/proc"): number[] {
  const entry = `${RUN_TOKEN_VARIABLE}=${token}`;
  return readdirSync(proc)
    .filter((name) => /^\d+$/.test(name))
    .filter((name) => {
      try {
        return readFileSync(`${proc}/${name}/environ`, "utf8").split("\0").includes(entry);
      } catch {
        return false; // It ended, or it belongs to another user.
      }
    })
    .map(Number);
}

/** macOS hides the environment of its own programs (`sleep`, `sh`), so those are never found this way. */
export function findTokenHolders(token: string): number[] {
  if (process.platform === "linux") return tokenHoldersInProc(token);
  let text: string;
  try {
    text = ps("-axEww", "-o", "pid=,command=");
  } catch {
    // The original error can carry the output, and with it other programs' secrets.
    throw new Error("Could not search running processes for the run token");
  }
  return parseTokenHolders(text, token);
}
