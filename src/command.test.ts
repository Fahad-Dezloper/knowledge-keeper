import { expect, it } from "vitest";
import { CommandError, runChecked, runCommand } from "./command.ts";

const node = process.execPath;

it("passes arguments as they are, never through a shell", async () => {
  const result = await runCommand(node, ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "$(echo hi)", "a; b"]);
  expect(JSON.parse(result.stdout)).toEqual(["$(echo hi)", "a; b"]);
});

it("stops a program that runs too long", async () => {
  await expect(runCommand(node, ["-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 200 })).rejects.toThrow(/longer than 200 ms/);
});

it("stops a program that writes too much", async () => {
  await expect(runCommand(node, ["-e", "process.stdout.write('x'.repeat(100000))"], { maxOutputBytes: 1000 })).rejects.toThrow(CommandError);
});

it("treats a non-zero exit as an error in runChecked", async () => {
  await expect(runChecked(runCommand, node, ["-e", "console.error('bad thing'); process.exit(3)"])).rejects.toThrow(/exited 3: bad thing/);
});
