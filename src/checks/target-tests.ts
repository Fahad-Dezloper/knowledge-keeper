/**
 * Rules 3 and 4, enforced by code after Tirion returns:
 * - the target's own tests pass three times in a row on unchanged source;
 * - each new test fails when the behaviour it names is broken, in a scratch copy.
 */
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { runChecked, type RunCommand } from "../command.ts";
import type { ScribeTest } from "../schemas.ts";
import { confinePath } from "../safe-path.ts";
import { isAllowedPath } from "./allowed-paths.ts";

export interface TargetTestDeps {
  readonly run: RunCommand;
  /** PATH and HOME for npm and node. No secrets. */
  readonly env: NodeJS.ProcessEnv;
  readonly scratchRoot: string;
  readonly timeoutMs?: number;
}

export const REQUIRED_RUNS = 3;

export interface RunsResult {
  readonly passingRuns: number;
  readonly failure?: string;
}

const tail = (text: string): string => text.trim().split("\n").slice(-6).join(" | ").slice(0, 400);

/** Source unchanged: since `baseCommit` only allowed paths changed, and nothing is left uncommitted. */
export async function sourceUnchanged(dir: string, baseCommit: string, run: RunCommand): Promise<string | undefined> {
  const changed = (await runChecked(run, "git", ["diff", "--name-only", baseCommit, "HEAD"], { cwd: dir })).split("\n").filter(Boolean);
  const outside = changed.filter((path) => !isAllowedPath(path));
  if (outside.length > 0) return `source changed since ${baseCommit.slice(0, 12)}: ${outside.slice(0, 10).join(", ")}`;
  const dirty = (await runChecked(run, "git", ["status", "--porcelain"], { cwd: dir })).split("\n").filter(Boolean);
  return dirty.length > 0 ? `uncommitted changes: ${dirty.slice(0, 10).join(", ")}` : undefined;
}

export async function stableRuns(dir: string, baseCommit: string, deps: TargetTestDeps): Promise<RunsResult> {
  const before = await sourceUnchanged(dir, baseCommit, deps.run);
  if (before !== undefined) return { passingRuns: 0, failure: before };
  for (let attempt = 1; attempt <= REQUIRED_RUNS; attempt += 1) {
    const result = await deps.run("npm", ["test"], { cwd: dir, env: deps.env, timeoutMs: deps.timeoutMs ?? 600_000 });
    if (result.code !== 0) return { passingRuns: attempt - 1, failure: `run ${String(attempt)} failed: ${tail(result.stdout + result.stderr)}` };
    const after = await sourceUnchanged(dir, baseCommit, deps.run);
    if (after !== undefined) return { passingRuns: attempt - 1, failure: `run ${String(attempt)} changed the files: ${after}` };
  }
  return { passingRuns: REQUIRED_RUNS };
}

interface MochaReport {
  readonly passes: readonly { readonly fullTitle: string }[];
  readonly failures: readonly { readonly fullTitle: string }[];
}

/** Mocha's JSON report. Anything a test printed before it is skipped. */
export function parseMochaReport(stdout: string): MochaReport | undefined {
  const start = stdout.indexOf("{\n");
  if (start < 0) return undefined;
  try {
    const data = JSON.parse(stdout.slice(start)) as Partial<MochaReport>;
    return Array.isArray(data.passes) && Array.isArray(data.failures) ? { passes: data.passes, failures: data.failures } : undefined;
  } catch {
    return undefined;
  }
}

async function mocha(dir: string, file: string, deps: TargetTestDeps): Promise<MochaReport | string> {
  // Absolute, because mocha runs with `dir` as its working directory.
  const bin = join(resolve(dir), "node_modules", "mocha", "bin", "mocha.js");
  const result = await deps.run("node", [bin, "--reporter", "json", file], { cwd: dir, env: deps.env, timeoutMs: deps.timeoutMs ?? 300_000 });
  return parseMochaReport(result.stdout) ?? `mocha gave no report (exit ${String(result.code)}): ${tail(result.stderr)}`;
}

const named = (report: MochaReport, list: "passes" | "failures", name: string): boolean => report[list].some(({ fullTitle }) => fullTitle.includes(name));

/** Why a break cannot be applied, or the broken text. */
export function applyBreak(text: string, { find, replace }: Pick<ScribeTest["breakWith"], "find" | "replace">): string | { readonly refused: string } {
  const first = text.indexOf(find);
  if (first < 0) return { refused: "the text to break was not found" };
  if (text.indexOf(find, first + 1) >= 0) return { refused: "the text to break appears more than once" };
  if (find === replace) return { refused: "the break changes nothing" };
  return text.slice(0, first) + replace + text.slice(first + find.length);
}

export interface CanFailResult {
  readonly name: string;
  readonly failed: boolean;
  readonly reason?: string;
}

/** A scratch copy of the worktree without `.git`; `node_modules` points at the same installed packages. */
function scratchCopy(dir: string, root: string): string {
  const scratch = mkdtempSync(join(root, "kk-can-fail-"));
  cpSync(dir, scratch, { recursive: true, filter: (source) => !["node_modules", ".git"].includes(basename(source)) || source === dir });
  const modules = join(dir, "node_modules");
  if (existsSync(modules)) symlinkSync(realpathSync(modules), join(scratch, "node_modules"));
  return scratch;
}

export async function canFail(dir: string, tests: readonly ScribeTest[], deps: TargetTestDeps): Promise<readonly CanFailResult[]> {
  const results: CanFailResult[] = [];
  for (const test of tests) {
    const result = (failed: boolean, reason?: string): CanFailResult => ({ name: test.name, failed, ...(reason === undefined ? {} : { reason }) });
    const target = test.breakWith.file;
    if (isAllowedPath(target) || target.startsWith("docs/") || target.split("/").includes("..")) {
      results.push(result(false, `the break must change the source, not ${target}`));
      continue;
    }
    let source: string;
    try {
      // Both paths come from the model's report: they must stay inside the worktree, symlinks included.
      source = confinePath(dir, target);
      confinePath(dir, test.file);
    } catch (error) {
      results.push(result(false, error instanceof Error ? error.message : String(error)));
      continue;
    }
    if (!existsSync(source) || !existsSync(join(dir, test.file))) {
      results.push(result(false, `${existsSync(source) ? test.file : target} does not exist`));
      continue;
    }
    const unchanged = await mocha(dir, test.file, deps);
    if (typeof unchanged === "string" || !named(unchanged, "passes", test.name)) {
      results.push(result(false, typeof unchanged === "string" ? unchanged : `no passing test named "${test.name}" in ${test.file}`));
      continue;
    }
    const broken = applyBreak(readFileSync(source, "utf8"), test.breakWith);
    if (typeof broken !== "string") {
      results.push(result(false, broken.refused));
      continue;
    }
    const scratch = scratchCopy(dir, deps.scratchRoot);
    try {
      writeFileSync(confinePath(scratch, target), broken);
      const report = await mocha(scratch, test.file, deps);
      if (typeof report === "string") results.push(result(false, report));
      else results.push(named(report, "failures", test.name) ? result(true) : result(false, `"${test.name}" still passed with the behaviour broken`));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  return results;
}
