/**
 * Spike 1: does headless Tirion run inside Omega's LocalSandbox with its saved sign-in, and what is
 * the least it needs?
 *
 *   node spikes/01-tirion-in-omega.ts                                     the recorded matrix
 *   node spikes/01-tirion-in-omega.ts --env HOME,PATH --write ~/.tirion   one trial
 *
 * Needs a signed-in `tirion` and spends model quota. Prints variable names and paths, never values
 * of credentials.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { FIXED_PATH, findTool } from "../src/fixed-path.ts";
import {
  createTempRepo,
  expandHome,
  pickEnv,
  RESULT_FILE,
  runTirionInOmega,
  TIRION,
  TIRION_NEEDS,
} from "./tirion-in-omega.ts";

const EXPECTED = "hello from tirion";
const PROMPT = `Create a file named hello.txt containing exactly this text: ${EXPECTED}\nDo nothing else.`;

export interface Trial {
  readonly env: readonly string[];
  readonly writable: readonly string[];
  readonly readable: readonly string[];
  readonly prompt?: string;
}

/** What the macOS kernel refused to Tirion and the programs it started, as "operation path" lines. */
function refusals(since: Date): string[] {
  const start = `@${Math.floor(since.getTime() / 1000)}`;
  const predicate = 'sender == "Sandbox" AND eventMessage CONTAINS "deny"';
  const log = execFileSync("/usr/bin/log", ["show", "--style", "compact", "--start", start, "--predicate", predicate], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const found = [...log.matchAll(/Sandbox: (tirion|claude|security|node|git|sh|bash|zsh)\(\d+\) deny\(\d+\) (.+)/g)];
  return [...new Set(found.map((match) => `${match[1] ?? ""}: ${match[2] ?? ""}`))].sort((a, b) => a.localeCompare(b));
}

export async function runTrial(trial: Trial): Promise<boolean> {
  const repo = createTempRepo("kk-spike1-");
  const since = new Date();
  try {
    const run = await runTirionInOmega({
      tirion: TIRION,
      repo,
      prompt: trial.prompt ?? PROMPT,
      env: pickEnv(trial.env),
      writablePaths: trial.writable.map(expandHome),
      readableSecrets: trial.readable.map(expandHome),
    });
    const helloPath = join(repo, "hello.txt");
    const content = existsSync(helloPath) ? readFileSync(helloPath, "utf8").trimEnd() : undefined;
    const changed = execFileSync(findTool("git"), ["status", "--porcelain"], { cwd: repo, encoding: "utf8", env: { ...process.env, PATH: FIXED_PATH } })
      .split("\n")
      .filter((line) => line !== "" && !line.endsWith(RESULT_FILE));
    const passed =
      run.session.status === "succeeded" &&
      run.result.kind === "ok" &&
      run.confinementActive &&
      content === EXPECTED &&
      changed.join() === "?? hello.txt";
    console.log(`\n=== env [${trial.env.join(", ")}] extra writable [${trial.writable.join(", ")}] readable secret [${trial.readable.join(", ")}]`);
    console.log(`${passed ? "PASS" : "FAIL"} status=${run.session.status} exit=${run.session.result?.exitCode ?? "none"} ms=${run.session.result?.durationMs ?? "?"} confined=${run.confinementActive}`);
    console.log(`result file: ${JSON.stringify(run.result)}`);
    console.log(`changed: ${JSON.stringify(changed)}`);
    if (run.session.error !== undefined) console.log(`omega error: ${run.session.error}`);
    console.log(`stderr: ${(run.session.result?.stderr ?? "").trim().slice(0, 2_000)}`);
    console.log(`kernel refusals:\n  ${refusals(since).slice(0, 40).join("\n  ")}`);
    return passed;
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

const { values } = parseArgs({
  options: { env: { type: "string" }, write: { type: "string" }, read: { type: "string" }, prompt: { type: "string" } },
});
const list = (value: string | undefined): string[] => (value ?? "").split(",").filter((part) => part !== "");

const MINIMUM: Trial = TIRION_NEEDS;

async function runMatrix(): Promise<boolean> {
  const outcomes: { readonly name: string; readonly expected: boolean; readonly passed: boolean }[] = [];
  const attempt = async (name: string, expected: boolean, trial: Trial): Promise<void> => {
    outcomes.push({ name, expected, passed: await runTrial(trial) });
  };
  await attempt("minimum, first run", true, MINIMUM);
  await attempt("minimum, second run", true, MINIMUM);
  for (const key of ["env", "writable", "readable"] as const) {
    for (const entry of MINIMUM[key]) {
      await attempt(`without ${entry}`, false, { ...MINIMUM, [key]: MINIMUM[key].filter((other) => other !== entry) });
    }
  }
  console.log("\n=== summary");
  for (const { name, expected, passed } of outcomes) {
    console.log(`${passed ? "PASS" : "FAIL"}  ${passed === expected ? "as expected" : "UNEXPECTED "}  ${name}`);
  }
  return outcomes.every(({ expected, passed }) => expected === passed);
}

const single = values.env !== undefined || values.write !== undefined || values.read !== undefined;
const ok = single
  ? await runTrial({
      env: list(values.env),
      writable: list(values.write),
      readable: list(values.read),
      ...(values.prompt !== undefined ? { prompt: values.prompt } : {}),
    })
  : await runMatrix();
if (!ok) process.exitCode = 1;
