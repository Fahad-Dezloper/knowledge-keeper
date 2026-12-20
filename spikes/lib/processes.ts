import { execFileSync } from "node:child_process";

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly command: string;
}

export function parseProcessTable(text: string): ProcessRow[] {
  return text.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (match === null) return [];
    return [{ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), command: match[4] ?? "" }];
  });
}

export const listProcesses = (): ProcessRow[] =>
  parseProcessTable(execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,comm="], { encoding: "utf8" }));

/** `root` and everything below it, from one snapshot of the process table. */
export function processTree(rows: readonly ProcessRow[], root: number): ProcessRow[] {
  const tree = rows.filter((row) => row.pid === root);
  for (const parent of tree) {
    tree.push(...rows.filter((row) => row.ppid === parent.pid && !tree.includes(row)));
  }
  return tree;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
