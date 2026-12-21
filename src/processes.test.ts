import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseProcessTable, parseTokenHolders, processTree, tokenHoldersInProc } from "./processes.ts";

const TABLE = `
    1     0     1 Ss   Mon Dec 21 01:00:00 2026     /sbin/launchd
   10     1    10 S+   Mon Dec 21 01:41:41 2026     node
   20    10    20 S    Mon Dec  7 01:41:42 2026     /Applications/My App/tirion
   21    20    20 S    Mon Dec 21 01:41:43 2026     claude
   22    20    20 Z    Mon Dec 21 01:41:43 2026     (git)
   30     1    30 S    Mon Dec 21 01:41:44 2026     other
`;

it("finds a process and everything below it, across process groups, without zombies", () => {
  expect(processTree(parseProcessTable(TABLE), 10).map((row) => row.pid)).toEqual([10, 20, 21]);
});

it("keeps spaces in the command and returns nothing for an unknown root", () => {
  const rows = parseProcessTable(TABLE);
  expect(rows.find((row) => row.pid === 20)).toEqual({
    pid: 20,
    ppid: 10,
    pgid: 20,
    startedAt: "Mon Dec 7 01:41:42 2026",
    command: "/Applications/My App/tirion",
  });
  expect(processTree(rows, 99)).toEqual([]);
});

it("skips lines that are not process rows, and stays fast on long ones", () => {
  const odd = [
    "  PID  PPID",
    "   5     1     5 S    Mon Dec 21 01:41:44 2026",
    "   x     1     5 S    Mon Dec 21 01:41:44 2026     bad-pid",
    "   6     1     6 S    Monday Dec 21 01:41:44 2026  bad-day",
    "   7     1     7 S    Mon Dec 21 1:41:44 2026     bad-time",
    "   8     1     8 S    Mon Dec 21 01:41:44 26       bad-year",
    "\t9\t1\t9\tR\tTue\tDec\t22\t23:59:59\t2026\ttabbed  cmd  ",
  ].join("\n");
  expect(parseProcessTable(odd)).toEqual([{ pid: 9, ppid: 1, pgid: 9, startedAt: "Tue Dec 22 23:59:59 2026", command: "tabbed  cmd" }]);
  const start = performance.now();
  expect(parseProcessTable(`1 1 1 S Mon Dec 21 ${" ".repeat(100_000)}x`)).toEqual([]);
  expect(performance.now() - start).toBeLessThan(1_000);
});

it("finds token holders by the exact token only", () => {
  const text = "  11 node a.js HOME=/x KEEPER_RUN_TOKEN=abc USER=y\n  12 node KEEPER_RUN_TOKEN=abcd\n  13 node\n";
  expect(parseTokenHolders(text, "abc")).toEqual([11]);
});

it("reads the Linux process folder, skipping processes that are gone", () => {
  const proc = mkdtempSync(join(tmpdir(), "kk-proc-"));
  try {
    for (const name of ["11", "12", "13", "self"]) mkdirSync(join(proc, name));
    writeFileSync(join(proc, "11", "environ"), "HOME=/x\0KEEPER_RUN_TOKEN=abc\0");
    writeFileSync(join(proc, "12", "environ"), "KEEPER_RUN_TOKEN=abcd\0");
    expect(tokenHoldersInProc("abc", proc)).toEqual([11]);
  } finally {
    rmSync(proc, { recursive: true, force: true });
  }
});
