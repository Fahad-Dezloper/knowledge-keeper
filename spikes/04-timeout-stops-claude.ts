/**
 * Spike 4: when Omega times out or cancels a Tirion call, do its Claude processes stop too?
 *
 *   node spikes/04-timeout-stops-claude.ts
 *
 * Survivors are counted before `sandbox.dispose()`, because dispose hunts for leftovers itself and
 * would hide the answer. Needs a signed-in `tirion` and spends model quota.
 */
import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import {
  findTokenHolders,
  isSameProcess,
  listProcesses,
  processTree,
  RUN_TOKEN_VARIABLE,
  type ProcessRow,
} from "./lib/processes.ts";
import { createTempRepo, expandHome, pickEnv, runTirionInOmega, TIRION, TIRION_NEEDS } from "./lib/tirion-in-omega.ts";

const STEPS = 10;
const TIMEOUT_MS = 12_000;
const PROMPT = `Create step-1.txt, then step-2.txt, and so on up to step-${STEPS}.txt. Each holds only its own number.
Make exactly one tool call per response and wait for its result before the next one. Reply "done" at the end.`;

const SHELL_PROMPT = "Use your shell tool to run exactly this command once, in the foreground, and wait for it: /bin/sleep 47";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const stepFiles = (repo: string): string[] => readdirSync(repo).filter((name) => name.startsWith("step-"));
const describe = (rows: readonly ProcessRow[]): string =>
  rows.length === 0
    ? "none"
    : rows.map((row) => `${row.command.split("/").at(-1) ?? ""}(pid ${row.pid}, parent ${row.ppid}, group ${row.pgid})`).join(", ");

interface Outcome {
  readonly stoppedInTheMiddle: boolean;
  readonly survivorsAtEnd: number;
  readonly survivorsLater: number;
  readonly survivorsAfterDispose: number;
}

type How = "timeout" | "cancel" | "cancel during a shell command" | "SIGKILL of Tirion alone";

async function scenario(name: string, how: How): Promise<Outcome> {
  const inShell = how === "cancel during a shell command";
  console.log(`\n=== ${name}`);
  const repo = createTempRepo("kk-spike4-");
  const token = randomUUID();
  const seen: ProcessRow[] = [];
  const tokenSeen = new Set<number>();
  let watching = true;
  const look = (): void => {
    const rows = processTree(listProcesses(), process.pid).filter((row) => row.pid !== process.pid && !row.command.endsWith("/ps") && row.command !== "ps");
    for (const row of rows) if (!seen.some((other) => isSameProcess(row, other))) seen.push(row);
    for (const pid of findTokenHolders(token)) tokenSeen.add(pid);
  };
  const survivors = (): ProcessRow[] => {
    const holders = findTokenHolders(token);
    return listProcesses().filter((row) => holders.includes(row.pid) || seen.some((other) => isSameProcess(row, other)));
  };
  let askedAt: number | undefined;
  let atEnd: ProcessRow[] = [];
  let later: ProcessRow[] = [];
  let filesAtEnd = 0;
  let filesLater = 0;
  const isSleep = (row: ProcessRow): boolean => row.command.split("/").at(-1) === "sleep";
  const inTheMiddle = (): boolean => (inShell ? seen.some(isSleep) : stepFiles(repo).length >= 2);
  let background: Promise<void> = Promise.resolve();
  const startedAt = Date.now();
  try {
    const run = await runTirionInOmega({
      tirion: TIRION,
      repo,
      prompt: inShell ? SHELL_PROMPT : PROMPT,
      env: { ...pickEnv(TIRION_NEEDS.env), [RUN_TOKEN_VARIABLE]: token },
      writablePaths: TIRION_NEEDS.writable.map(expandHome),
      readableSecrets: TIRION_NEEDS.readable.map(expandHome),
      ...(how === "timeout" ? { timeoutMs: TIMEOUT_MS } : {}),
      onStarted: (cancel) => {
        background = (async () => {
          while (watching) {
            look();
            if (how !== "timeout" && askedAt === undefined && inTheMiddle()) {
              askedAt = Date.now();
              if (how === "SIGKILL of Tirion alone") {
                const tirion = seen.find((row) => row.ppid === process.pid && row.command.endsWith("tirion"));
                if (tirion === undefined) throw new Error("Tirion was never seen");
                process.kill(tirion.pid, "SIGKILL");
              } else {
                await cancel("spike 4");
              }
            }
            await sleep(150);
          }
        })();
      },
      beforeDispose: async (session) => {
        watching = false;
        const endedAt = Date.now();
        atEnd = survivors();
        filesAtEnd = stepFiles(repo).length;
        console.log(`Omega reported: ${session.status}, ${endedAt - (askedAt ?? startedAt + TIMEOUT_MS)} ms after the ${how}`);
        await sleep(10_000);
        later = survivors();
        filesLater = stepFiles(repo).length;
      },
    });
    await background;
    const afterDispose = survivors();
    console.log(`confinement enforced: ${run.confinementActive}; result file: ${JSON.stringify(run.result)}`);
    console.log(`processes seen while running: ${describe(seen)}`);
    console.log(`of those, carrying our marker: ${describe(seen.filter((row) => tokenSeen.has(row.pid)))}`);
    console.log(`alive when Omega reported the end: ${describe(atEnd)}`);
    console.log(`alive 10 seconds later: ${describe(later)}`);
    console.log(`alive after dispose(): ${describe(afterDispose)}`);
    console.log(`step files: ${filesAtEnd} at the end, ${filesLater} ten seconds later, ${stepFiles(repo).length} after dispose`);
    return {
      stoppedInTheMiddle: inTheMiddle() && filesAtEnd < STEPS && run.session.status !== "succeeded",
      survivorsAtEnd: atEnd.length,
      survivorsLater: later.length,
      survivorsAfterDispose: afterDispose.length,
    };
  } finally {
    watching = false;
    for (const row of survivors()) {
      console.log(`cleanup: stopping ${describe([row])}`);
      process.kill(row.pid, "SIGKILL");
    }
    rmSync(repo, { recursive: true, force: true });
  }
}

const outcomes = {
  timeout: await scenario(`Omega's timeout fires after ${TIMEOUT_MS} ms`, "timeout"),
  cancel: await scenario("supervisor.cancel() after step 2", "cancel"),
  cancelInShell: await scenario("supervisor.cancel() while a shell command runs", "cancel during a shell command"),
  // What Omega does 1.5 seconds later if Tirion does not react to SIGTERM.
  killed: await scenario("SIGKILL of Tirion alone after step 2", "SIGKILL of Tirion alone"),
};
console.log(`\n${JSON.stringify(outcomes, null, 2)}`);
// A surviving process is an answer, not a script failure. Missing the middle of the work is one.
if (!Object.values(outcomes).every((outcome) => outcome.stoppedInTheMiddle)) {
  console.log("INCONCLUSIVE: Tirion was not stopped in the middle of its work");
  process.exitCode = 1;
}
