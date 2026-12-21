/**
 * The target's test count at one commit, measured with mocha's JSON reporter in a scratch worktree that
 * borrows the clone's node_modules. Numbers are measured or left out: a run without a report gives none.
 */
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runChecked, type RunCommand } from "../command.ts";
import type { TestCounts } from "../ledger.ts";

/** Mocha's `stats` from its JSON report. Anything printed before the report is skipped. */
export function parseMochaStats(stdout: string): TestCounts | undefined {
  for (let start = stdout.indexOf("{"); start >= 0; start = stdout.indexOf("{", start + 1)) {
    try {
      const data = JSON.parse(stdout.slice(start)) as { stats?: { passes?: unknown; failures?: unknown; pending?: unknown } };
      const { passes, failures, pending } = data.stats ?? {};
      if (typeof passes === "number" && typeof failures === "number" && typeof pending === "number") return { passes, failures, pending };
      return undefined;
    } catch {
      // Not the start of the report.
    }
  }
  return undefined;
}

export async function measureTests(targetDir: string, commit: string, run: RunCommand): Promise<TestCounts> {
  const scratch = mkdtempSync(join(tmpdir(), "kk-measure-"));
  const dir = join(scratch, "target");
  try {
    await runChecked(run, "git", ["worktree", "add", "--detach", dir, commit], { cwd: targetDir });
    const modules = join(targetDir, "node_modules");
    if (!existsSync(modules)) throw new Error("The target clone has no node_modules: run npm ci there first");
    symlinkSync(modules, join(dir, "node_modules"), "dir");
    const mocha = join(modules, "mocha", "bin", "mocha.js");
    const PATH = [dirname(process.execPath), "/usr/bin", "/bin"].join(":");
    const result = await run(process.execPath, [mocha, "--reporter", "json"], { cwd: dir, env: { PATH, HOME: process.env["HOME"] ?? "" }, timeoutMs: 15 * 60_000 });
    const stats = parseMochaStats(result.stdout);
    if (stats === undefined) throw new Error(`mocha gave no JSON report (exit ${String(result.code)})`);
    return stats;
  } finally {
    await run("git", ["worktree", "remove", "--force", dir], { cwd: targetDir });
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The fork's base branch as it is now, fetched without writing anything to the fork. */
export async function fetchBaseHead(targetDir: string, branch: string, run: RunCommand): Promise<string> {
  await runChecked(run, "git", ["fetch", "--no-tags", "origin", branch], { cwd: targetDir });
  return (await runChecked(run, "git", ["rev-parse", "FETCH_HEAD"], { cwd: targetDir })).trim();
}
