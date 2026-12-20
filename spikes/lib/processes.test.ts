import { expect, it } from "vitest";
import { parseProcessTable, processTree } from "./processes.ts";

const TABLE = `
    1     0     1 /sbin/launchd
   10     1    10 node
   20    10    20 /Applications/My App/tirion
   21    20    20 claude
   30     1    30 other
`;

it("finds a process and everything below it, across process groups", () => {
  expect(processTree(parseProcessTable(TABLE), 10).map((row) => row.pid)).toEqual([10, 20, 21]);
});

it("keeps spaces in the command and returns nothing for an unknown root", () => {
  const rows = parseProcessTable(TABLE);
  expect(rows.find((row) => row.pid === 20)).toEqual({ pid: 20, ppid: 10, pgid: 20, command: "/Applications/My App/tirion" });
  expect(processTree(rows, 99)).toEqual([]);
});
