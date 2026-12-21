/**
 * Spike 6: can a headless crew Tirion start Tirion's shared background service, or any other
 * long-lived Tirion helper, as its own child?
 *
 *   node spikes/06-background-service.ts
 *
 * The user runs Tirion interactively on this machine too, so the process registry must never stop a
 * process they share. This spike only watches: it stops nothing it did not start, and stops a service
 * only if it was not running before and was started during this spike.
 * Needs a signed-in `tirion` and spends a little model quota.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { findTokenHolders, listProcesses, processTree, RUN_TOKEN_VARIABLE, type ProcessRow } from "../src/processes.ts";
import { createTempRepo, expandHome, pickEnv, runTirionInOmega, TIRION, TIRION_NEEDS, tirionArgs } from "./tirion-in-omega.ts";

const HOST_ENV = { ...process.env };
const PROMPT = `Create hello.txt containing only the word hi. Make one tool call, then reply "done".`;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const key = ({ pid, startedAt }: ProcessRow): string => `${pid}@${startedAt}`;

interface Sighting {
  readonly row: ProcessRow;
  readonly label: string;
  readonly chain: string;
  readonly inOurTree: boolean;
  holdsToken: boolean;
}

function serviceRunning(): boolean {
  const out = execFileSync(TIRION, ["service", "status", "--json"], { env: HOST_ENV, encoding: "utf8", timeout: 20_000 });
  return (JSON.parse(out) as { data: { running: boolean } }).data.running;
}

/** The program and its internal subcommand only, such as `tirion __tirion_telemetry_sender`. */
function label(pid: number): string {
  try {
    const args = execFileSync("/bin/ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" }).trim().split(/\s+/);
    const sub = args.slice(1).find((arg) => arg.startsWith("__") || arg === "service");
    return [basename(args[0] ?? "?"), sub].filter(Boolean).join(" ");
  } catch {
    return "(ended)";
  }
}

function parentChain(rows: readonly ProcessRow[], pid: number): string {
  const names: string[] = [];
  let row = rows.find((candidate) => candidate.pid === pid);
  while (row !== undefined && names.length < 12) {
    names.push(`${basename(row.command)}(${row.pid})`);
    const ppid = row.ppid;
    row = ppid === 0 ? undefined : rows.find((candidate) => candidate.pid === ppid);
  }
  return names.join(" <- ");
}

interface Case {
  readonly name: string;
  readonly run: (repo: string, token: string) => Promise<string>;
}

const underOmega =
  (extraArgs: readonly string[]) =>
  async (repo: string, token: string): Promise<string> => {
    const run = await runTirionInOmega({
      tirion: TIRION,
      repo,
      prompt: PROMPT,
      extraArgs,
      env: { ...pickEnv(TIRION_NEEDS.env), [RUN_TOKEN_VARIABLE]: token },
      writablePaths: TIRION_NEEDS.writable.map(expandHome),
      readableSecrets: TIRION_NEEDS.readable.map(expandHome),
      timeoutMs: 180_000,
    });
    return run.session.status;
  };

/** The same headless launch with no Omega around it, so Tirion's own defaults decide everything. */
const direct = (repo: string, token: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn(TIRION, tirionArgs(), { cwd: repo, env: { ...HOST_ENV, [RUN_TOKEN_VARIABLE]: token }, stdio: ["pipe", "ignore", "ignore"] });
    child.stdin.end(PROMPT);
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      resolve(signal === null ? `exit ${String(code)}` : `signal ${signal}`);
    });
  });

const CASES: readonly Case[] = [
  { name: "under Omega, as the crew runs it", run: underOmega([]) },
  { name: "under Omega, with --in-process", run: underOmega(["--in-process"]) },
  { name: "directly, without Omega", run: direct },
];

async function watch(testCase: Case): Promise<{ appeared: boolean; inTree: boolean }> {
  const baseline = new Set(listProcesses().map(key));
  const before = serviceRunning();
  const token = randomUUID();
  const repo = createTempRepo("kk-spike6-");
  const seen = new Map<string, Sighting>();
  // Changed by the watcher loop below, so kept in an object TypeScript does not narrow.
  const state = { serviceSeenRunning: false, done: false };

  const look = (): void => {
    const rows = listProcesses();
    const ours = new Set(processTree(rows, process.pid).map(key));
    const holders = new Set(findTokenHolders(token));
    for (const row of rows) {
      if (baseline.has(key(row))) continue;
      const tirionBinary = basename(row.command) === "tirion";
      const known = seen.get(key(row));
      if (known !== undefined) {
        known.holdsToken ||= holders.has(row.pid);
        continue;
      }
      if (!tirionBinary && !holders.has(row.pid)) continue;
      seen.set(key(row), { row, label: label(row.pid), chain: parentChain(rows, row.pid), inOurTree: ours.has(key(row)), holdsToken: holders.has(row.pid) });
    }
  };

  const watcher = (async () => {
    let ticks = 0;
    while (!state.done) {
      look();
      if (ticks++ % 20 === 0) state.serviceSeenRunning ||= serviceRunning();
      await sleep(100);
    }
  })();
  let outcome: string;
  try {
    outcome = await testCase.run(repo, token);
  } finally {
    state.done = true;
    await watcher;
  }
  look();
  await sleep(3_000);
  const after = serviceRunning();
  const alive = new Set(listProcesses().map(key));

  console.log(`\n== ${testCase.name}`);
  console.log(`Tirion: ${outcome}; hello.txt ${existsSync(join(repo, "hello.txt")) ? "created" : "missing"}`);
  console.log(`service running: before ${before}, seen during ${state.serviceSeenRunning}, 3 s after ${after}`);
  console.log("new Tirion processes and token holders (label | in our tree | holds token | alive 3 s after | parents):");
  for (const sighting of seen.values()) {
    console.log(`  ${sighting.label} (pid ${sighting.row.pid}) | ${sighting.inOurTree} | ${sighting.holdsToken} | ${alive.has(key(sighting.row))} | ${sighting.chain}`);
  }
  // A child that ended with the run is ordinary work. What matters is a Tirion process that outlives it.
  const helpers = [...seen.values()].filter((sighting) => alive.has(key(sighting.row)));
  const shortLived = [...seen.values()].filter((sighting) => sighting.label !== "tirion" && !alive.has(key(sighting.row)));
  console.log(`short-lived Tirion helpers that ended with the run: ${shortLived.map(({ label: name }) => name).join(", ") || "none"}`);
  const appeared = (!before && (state.serviceSeenRunning || after)) || helpers.length > 0;
  if (!before && after) {
    // Restore the starting state. Only reached if the service was off at the start of this case.
    execFileSync(TIRION, ["service", "stop"], { env: HOST_ENV, stdio: "ignore", timeout: 60_000 });
    console.log(`service stopped again, running now: ${serviceRunning()}`);
  }
  rmSync(repo, { recursive: true, force: true });
  return { appeared, inTree: helpers.some((sighting) => sighting.inOurTree || sighting.holdsToken) };
}

const results = [];
for (const testCase of CASES) results.push({ name: testCase.name, ...(await watch(testCase)) });
console.log("\n== summary");
for (const { name, appeared, inTree } of results) {
  console.log(`${name}: the service or another Tirion process that outlives the run ${appeared ? "appeared" : "did not appear"}${appeared ? `, ${inTree ? "inside" : "outside"} the crew's tree or token` : ""}`);
}
