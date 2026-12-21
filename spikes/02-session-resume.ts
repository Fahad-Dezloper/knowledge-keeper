/**
 * Spike 2: does `--session-id <our id> --resume-existing` accept our id, and does the same session
 * continue when the identical command runs again after a kill?
 *
 *   node spikes/02-session-resume.ts
 *
 * A child process plays the crew: it runs Tirion under Omega exactly as spike 1 does. This process
 * kills it and looks at what is left. Needs a signed-in `tirion` and spends model quota.
 */
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonLines } from "../src/testing/jsonl.ts";
import { isAlive, listProcesses, processTree, type ProcessRow } from "../src/processes.ts";
import { keeperSessionId } from "../src/session-id.ts";
import { createTempRepo, expandHome, pickEnv, runTirionInOmega, TIRION, TIRION_NEEDS } from "./tirion-in-omega.ts";
import type { TirionResultRead } from "../src/tirion-result.ts";

const SELF = fileURLToPath(import.meta.url);
const STEPS = 6;
const PROMPT = `Work through these steps in order. Make exactly one tool call per response and wait for its result.
1. Read marker.txt and remember its text. If the file is gone, use the text you already remember.
2. Create step-1.txt, then step-2.txt, and so on up to step-${STEPS}.txt, one file per response. Each holds only its own number.
Skip any step file that already exists. Never write the marker text into a file. Reply "done" at the end.`;
const FOLLOW_UP =
  "Without using any tool: what exact text did marker.txt hold when you read it earlier in this conversation? Reply with that text only, or with UNKNOWN if you never read it.";

interface RunOutcome {
  readonly status: string;
  readonly exitCode: number | undefined;
  readonly stderr: string;
  readonly result: TirionResultRead;
}

async function runCrew(repo: string, id: string, prompt: string, outcomePath: string): Promise<void> {
  const run = await runTirionInOmega({
    tirion: TIRION,
    repo,
    prompt,
    extraArgs: ["--session-id", id, "--resume-existing"],
    env: pickEnv(TIRION_NEEDS.env),
    writablePaths: TIRION_NEEDS.writable.map(expandHome),
    readableSecrets: TIRION_NEEDS.readable.map(expandHome),
  });
  const outcome: RunOutcome = {
    status: run.session.status,
    exitCode: run.session.result?.exitCode,
    stderr: (run.session.result?.stderr ?? run.session.error ?? "").trim(),
    result: run.result,
  };
  writeFileSync(outcomePath, JSON.stringify(outcome));
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(what: string, ready: () => boolean, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(20);
  }
}

function startCrew(repo: string, id: string, prompt: string) {
  const outcomePath = `${repo}.outcome.json`;
  rmSync(outcomePath, { force: true });
  const child = spawn(process.execPath, [SELF, "--crew", repo, id, prompt, outcomePath], { stdio: "inherit" });
  const exited = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => {
      resolve();
    });
  });
  const { pid } = child;
  if (pid === undefined) throw new Error("The crew process did not start");
  return { pid, exited, outcomePath };
}

async function runToEnd(repo: string, id: string, prompt: string): Promise<RunOutcome> {
  const { exited, outcomePath } = startCrew(repo, id, prompt);
  await exited;
  const outcome = JSON.parse(readFileSync(outcomePath, "utf8")) as RunOutcome;
  rmSync(outcomePath, { force: true });
  return outcome;
}

/**
 * Every session Tirion saved for this repo, with counts of its event kinds. Tirion keeps its own
 * `sess_` id and stores ours as an alias for it, so "the same session" means the same `sess_` id.
 */
function savedSessions(repo: string): Record<string, Record<string, number>> {
  const workspaces = expandHome("~/.tirion/workspaces");
  const prefix = `${basename(repo).toLowerCase()}-`;
  const workspace = readdirSync(workspaces).find((name) => name.startsWith(prefix));
  if (workspace === undefined) return {};
  const dir = join(workspaces, workspace, "state/sessions");
  const sessions: Record<string, Record<string, number>> = {};
  for (const id of readdirSync(dir).filter((name) => name.startsWith("sess_"))) {
    const counts: Record<string, number> = {};
    for (const event of readJsonLines(join(dir, id, "events.jsonl"))) {
      const { kind } = event as { kind?: string };
      if (kind !== undefined && /^(session_started|session_resumed|user_message|tool_result)$/.test(kind)) {
        counts[kind] = (counts[kind] ?? 0) + 1;
      }
    }
    sessions[id] = counts;
  }
  return sessions;
}

const returnedId = (outcome: RunOutcome): string | undefined =>
  outcome.result.kind === "ok" ? outcome.result.result.sessionId : undefined;

const stepFiles = (repo: string): string[] => readdirSync(repo).filter((name) => name.startsWith("step-")).sort();

function report(label: string, value: unknown): void {
  console.log(`${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
}

/** Starts the crew and waits until Tirion has written step-2, so the kill lands in the middle of its turn. */
async function startAndReachMiddle(repo: string, id: string) {
  const crew = startCrew(repo, id, PROMPT);
  await waitFor("step-2.txt", () => existsSync(join(repo, "step-2.txt")));
  return { ...crew, tree: processTree(listProcesses(), crew.pid) };
}

const describeTree = (rows: readonly ProcessRow[]): string =>
  rows.map((row) => `${row.command.split("/").at(-1) ?? ""}(pid ${row.pid}, group ${row.pgid})`).join(" > ");

function killAll(rows: readonly ProcessRow[]): void {
  for (const { pid } of rows) {
    if (isAlive(pid)) process.kill(pid, "SIGKILL");
  }
}

async function scenario(name: string, killTirionToo: boolean): Promise<boolean> {
  console.log(`\n=== ${name}`);
  const repo = createTempRepo("kk-spike2-");
  const id = keeperSessionId("spike", randomUUID());
  const marker = `marker-${randomBytes(6).toString("hex")}`;
  writeFileSync(join(repo, "marker.txt"), marker);
  let tree: readonly ProcessRow[] = [];
  try {
    report("our id", id);
    const crew = await startAndReachMiddle(repo, id);
    tree = crew.tree;
    report("processes", describeTree(tree));
    if (killTirionToo) killAll(tree);
    else process.kill(crew.pid, "SIGKILL");
    await crew.exited;
    await sleep(300);
    const survivors = tree.filter(({ pid }) => isAlive(pid));
    report("alive after the kill", survivors.length === 0 ? "none" : describeTree(survivors));
    report("step files after the kill", stepFiles(repo));
    const interrupted = savedSessions(repo);
    report("saved sessions after the kill", interrupted);
    rmSync(join(repo, "marker.txt"));

    let again = await runToEnd(repo, id, PROMPT);
    report("same command again", again);
    if (survivors.length > 0) {
      await waitFor("the orphaned processes to end", () => !survivors.some(({ pid }) => isAlive(pid)));
      report("step files after the orphan ended", stepFiles(repo));
      again = await runToEnd(repo, id, PROMPT);
      report("same command after the orphan ended", again);
    }
    report("step files", stepFiles(repo));

    const followUp = await runToEnd(repo, id, FOLLOW_UP);
    report("follow-up", followUp);
    const final = savedSessions(repo);
    report("saved sessions at the end", final);
    const [killedId, ...others] = Object.keys(interrupted);
    const sameSession =
      killedId !== undefined &&
      others.length === 0 &&
      Object.keys(final).join() === killedId &&
      returnedId(again) === killedId &&
      returnedId(followUp) === killedId;
    const remembers = followUp.result.kind === "ok" && followUp.result.result.finalText.trim() === marker;
    report("killed session, rerun and follow-up are one session", sameSession);
    report("remembers text only the first run read", remembers);
    return sameSession && remembers && stepFiles(repo).length === STEPS;
  } finally {
    killAll(tree);
    rmSync(repo, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const whole = await scenario("kill everything: crew, Omega sandbox and Tirion", true);
  const crewOnly = await scenario("kill only the crew process", false);
  console.log(`\nkill everything: ${whole ? "PASS" : "FAIL"}\nkill only the crew: ${crewOnly ? "PASS" : "FAIL"}`);
  if (!whole || !crewOnly) process.exitCode = 1;
}

const [mode, repo, id, prompt, outcomePath] = process.argv.slice(2);
if (mode === "--crew" && repo !== undefined && id !== undefined && prompt !== undefined && outcomePath !== undefined) {
  await runCrew(repo, id, prompt, outcomePath);
} else {
  await main();
}
