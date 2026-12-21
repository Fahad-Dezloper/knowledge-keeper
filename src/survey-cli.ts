/**
 * npm run survey -- [--top 30] [--no-coverage] [--no-sonar]
 *
 * Ranks the target's functions and writes the full result to .work/survey/<commit>.json.
 * Prints no author names (the Respect rule).
 */
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runChecked, runCommand } from "./command.ts";
import { loadConfig } from "./config.ts";
import { replaceFile } from "./files.ts";
import { readV8Coverage } from "./surveyor/coverage.ts";
import { readSonar } from "./surveyor/sonar.ts";
import { formatTable } from "./surveyor/format.ts";
import { survey, type SurveyInput } from "./surveyor/survey.ts";

/** Runs the target's own tests, unchanged, with V8 coverage on. Reuses an earlier run for the same commit. */
async function coverageFor(repo: string, workDir: string, commit: string): Promise<SurveyInput["coverage"]> {
  const changed = await runChecked(runCommand, "git", ["status", "--porcelain", "--untracked-files=no"], { cwd: repo });
  if (changed.trim() !== "") return { available: false, reason: "the target has uncommitted changes, so coverage would not match the commit" };
  const dir = join(workDir, "coverage", commit);
  if (!existsSync(dir)) {
    const temp = `${dir}.partial`;
    rmSync(temp, { recursive: true, force: true });
    mkdirSync(temp, { recursive: true });
    const result = await runCommand("npm", ["test"], { cwd: repo, env: { ...process.env, NODE_V8_COVERAGE: temp }, timeoutMs: 600_000 });
    if (result.code !== 0) return { available: false, reason: `the target's own tests failed (exit ${String(result.code ?? result.signal)})` };
    renameSync(temp, dir);
  }
  return { available: true, map: readV8Coverage(dir, repo) };
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { top: { type: "string", default: "30" }, "no-coverage": { type: "boolean" }, "no-sonar": { type: "boolean" } } });
  const top = Number(values.top);
  if (!Number.isInteger(top) || top < 1) throw new Error("--top must be a positive whole number");
  const config = loadConfig();
  if (!existsSync(config.targetDir)) throw new Error(`No target clone at ${config.targetDir}`);
  const commit = (await runChecked(runCommand, "git", ["rev-parse", "HEAD"], { cwd: config.targetDir })).trim();
  const result = await survey({
    repo: config.targetDir,
    commit,
    coverage: values["no-coverage"] === true ? { available: false, reason: "turned off with --no-coverage" } : await coverageFor(config.targetDir, config.workDir, commit),
    sonar: values["no-sonar"] === true ? { available: false, reason: "turned off with --no-sonar" } : await readSonar(config.sonar),
  });
  const out = join(config.workDir, "survey", `${commit}.json`);
  mkdirSync(join(config.workDir, "survey"), { recursive: true });
  replaceFile(out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(formatTable(result, top));
  console.log(`\n${String(result.items.length)} functions surveyed. Full result: ${out}`);
}

await main();
