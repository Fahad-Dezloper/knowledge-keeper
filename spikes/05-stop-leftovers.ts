/**
 * Spike 5: after only the crew dies, does the process registry stop the real Tirion and its Claude
 * processes, so the same session can continue at once?
 *
 *   node spikes/05-stop-leftovers.ts
 *
 * Spike 2 showed the problem: Tirion kept running and editing, and the same command was refused.
 * Needs a signed-in `tirion` and spends model quota.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ProcessRegistry } from "../src/process-registry.ts";
import { isSameProcess, listProcesses, processTree, type ProcessRow } from "../src/processes.ts";
import { keeperSessionId } from "../src/session-id.ts";
import { createTempRepo, expandHome, pickEnv, runTirionInOmega, TIRION, TIRION_NEEDS } from "./tirion-in-omega.ts";

const SELF = fileURLToPath(import.meta.url);
const STEPS = 8;
const PROMPT = `Create step-1.txt, then step-2.txt, and so on up to step-${STEPS}.txt. Each holds only its own number.
Skip any that already exists. Make exactly one tool call per response. Reply "done" at the end.`;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const stepFiles = (repo: string): number => readdirSync(repo).filter((name) => name.startsWith("step-")).length;
const describe = (rows: readonly ProcessRow[]): string => rows.map(({ pid, command }) => `${basename(command)} (pid ${pid})`).join(", ") || "none";

const runTracked = (registryPath: string, repo: string, id: string) =>
  new ProcessRegistry(registryPath).track("spike-5", (env) =>
    runTirionInOmega({
      tirion: TIRION,
      repo,
      prompt: PROMPT,
      extraArgs: ["--session-id", id, "--resume-existing"],
      env: { ...pickEnv(TIRION_NEEDS.env), ...env },
      writablePaths: TIRION_NEEDS.writable.map(expandHome),
      readableSecrets: TIRION_NEEDS.readable.map(expandHome),
    }),
  );

async function main(): Promise<void> {
  const repo = createTempRepo("kk-spike5-");
  const registryPath = `${repo}.processes.jsonl`;
  const id = keeperSessionId("spike", randomUUID());
  const crew = spawn(process.execPath, [SELF, "--crew", registryPath, repo, id], { stdio: "inherit" });
  const exited = new Promise((resolve) => crew.once("exit", resolve));
  try {
    const deadline = Date.now() + 120_000;
    while (!existsSync(join(repo, "step-2.txt"))) {
      if (crew.exitCode !== null || Date.now() > deadline) throw new Error("Tirion never reached step 2");
      await sleep(20);
    }
    const tree = processTree(listProcesses(), crew.pid ?? 0).filter(({ pid }) => pid !== crew.pid);
    crew.kill("SIGKILL");
    await exited;
    await sleep(300);
    const alive = (): ProcessRow[] => listProcesses().filter((row) => tree.some((known) => isSameProcess(known, row)));
    const orphans = alive();
    console.log(`alive after only the crew was killed: ${describe(orphans)}`);

    const startedAt = Date.now();
    const stopped = (await new ProcessRegistry(registryPath).stopLeftovers()).flatMap((run) => run.stopped);
    const filesWhenStopped = stepFiles(repo);
    console.log(`registry stopped ${stopped.length} processes in ${Date.now() - startedAt} ms: ${stopped.map(({ pid }) => pid).join(", ")}`);
    const left = alive();
    console.log(`alive after that: ${describe(left)}`);
    await sleep(5_000);
    console.log(`step files: ${filesWhenStopped} when stopped, ${stepFiles(repo)} five seconds later`);
    const quiet = stepFiles(repo) === filesWhenStopped;

    const again = await runTracked(registryPath, repo, id);
    const { result } = again;
    console.log(`same session id again: ${again.session.status}, ${result.kind === "ok" ? result.result.sessionId : result.kind}, ${stepFiles(repo)} step files`);
    const passed = orphans.length > 0 && left.length === 0 && quiet && again.session.status === "succeeded" && stepFiles(repo) === STEPS;
    console.log(passed ? "PASS" : "FAIL");
    if (!passed) process.exitCode = 1;
  } finally {
    crew.kill("SIGKILL");
    await new ProcessRegistry(registryPath).stopLeftovers();
    rmSync(registryPath, { force: true });
    rmSync(repo, { recursive: true, force: true });
  }
}

const [mode, registryPath, repo, id] = process.argv.slice(2);
if (mode === "--crew" && registryPath !== undefined && repo !== undefined && id !== undefined) await runTracked(registryPath, repo, id);
else await main();
