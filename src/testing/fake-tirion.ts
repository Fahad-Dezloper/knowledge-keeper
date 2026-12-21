/**
 * Stands in for headless Tirion: a real process that keeps its session on disk, writes files one by
 * one, starts a helper in its own process group without our token (as Tirion does with Claude), and
 * refuses a session that another live process holds.
 *
 *   node fake-tirion.ts <world> <itemId> <round> <sessionId> [--hold] [--sleep=<ms>] [--why]
 *
 * `--sleep` waits that long before the first file, as a slow model would. `--why` also writes the why-note
 * `docs/why/<itemId>.md`, as the real Scribe must.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { replaceFile } from "../files.ts";
import { isSameProcess, listProcesses, type ProcessIdentity } from "../processes.ts";
import { appendJsonLine } from "./jsonl.ts";

const [world, itemId, round, sessionId, ...flags] = process.argv.slice(2);
const hold = flags.includes("--hold") ? "--hold" : undefined;
const sleepMs = Number(flags.find((flag) => flag.startsWith("--sleep="))?.slice("--sleep=".length) ?? "0");
const why = flags.includes("--why");
if (world === undefined || itemId === undefined || round === undefined || sessionId === undefined) throw new Error("Missing arguments");

const sessionPath = join(world, "sessions", `${sessionId}.json`);
const tests = join(world, "worktrees", itemId, "test");
mkdirSync(join(world, "sessions"), { recursive: true });
mkdirSync(tests, { recursive: true });

const session = (
  existsSync(sessionPath)
    ? JSON.parse(readFileSync(sessionPath, "utf8"))
    : { id: `sess_${createHash("sha1").update(sessionId).digest("hex").slice(0, 16)}`, turns: [] }
) as { id: string; turns: ProcessIdentity[] };
// Pid and start time, as the real Tirion must: a pid alone may belong to another process by now.
const running = listProcesses();
if (session.turns.some((turn) => running.some((row) => isSameProcess(row, turn)))) {
  console.error(`Session ${session.id} runs in another process`);
  process.exit(1);
}
const self = running.find(({ pid }) => pid === process.pid);
if (self === undefined) throw new Error("Could not read this process's own start time");
session.turns.push({ pid: self.pid, startedAt: self.startedAt });
replaceFile(sessionPath, JSON.stringify(session));

const helper = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { detached: true, stdio: "ignore", env: {} });
for (const pid of [process.pid, helper.pid]) appendJsonLine(join(world, "pids.jsonl"), pid);

if (sleepMs > 0) await new Promise((resolve) => setTimeout(resolve, sleepMs));
if (why) {
  const notes = join(world, "worktrees", itemId, "docs", "why");
  mkdirSync(notes, { recursive: true });
  writeFileSync(join(notes, `${itemId}.md`), `# Why ${itemId}\n\nWritten by the fake Scribe.\n`);
}
// The first round writes three parts. A repair round adds one file of its own, so its commit differs.
for (const part of round === "1" ? ["part-1", "part-2", "part-3"] : [`repair-${round}`]) {
  const path = join(tests, `${part}.js`);
  if (!existsSync(path)) writeFileSync(path, `// ${part}\n`);
  if (hold === "--hold") await new Promise(() => setInterval(() => undefined, 1_000));
  await new Promise((resolve) => setTimeout(resolve, 40));
}
replaceFile(join(world, "worktrees", itemId, `result-${round}.json`), JSON.stringify({ sessionId, tirionSessionId: session.id }));
helper.kill("SIGKILL");
