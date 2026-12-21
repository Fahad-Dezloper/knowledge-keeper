/** All of rules 2 to 4 for one change set, in order. The first failure parks the item with its reason. */
import type { CompleteChangeSet } from "../schemas.ts";
import { checkAllowedPaths } from "./allowed-paths.ts";
import { canFail, REQUIRED_RUNS, stableRuns, type CanFailResult, type TargetTestDeps } from "./target-tests.ts";

export type CheckOutcome =
  | {
      readonly ok: true;
      readonly checks: { readonly allowedPaths: true; readonly passingRuns: 3; readonly canFail: true };
      readonly canFail: readonly CanFailResult[];
    }
  | { readonly ok: false; readonly reason: string; readonly canFail?: readonly CanFailResult[] };

export async function runChecks(changes: CompleteChangeSet, worktree: string, deps: TargetTestDeps): Promise<CheckOutcome> {
  const paths = checkAllowedPaths(changes.changedFiles);
  if (paths !== undefined) return { ok: false, reason: `allowed paths: ${paths}` };
  if (changes.report === undefined) return { ok: false, reason: "Tirion gave no valid structured result, so the can-fail check has nothing to break" };
  const missing = changes.report.tests.filter(({ file }) => !changes.changedFiles.includes(file));
  if (missing.length > 0) return { ok: false, reason: `Tirion's result names tests in files it did not change: ${missing.map(({ file }) => file).join(", ")}` };
  const runs = await stableRuns(worktree, changes.baseCommit, deps);
  if (runs.passingRuns !== REQUIRED_RUNS) return { ok: false, reason: `tests on unchanged source: ${runs.failure ?? "not all runs passed"}` };
  const results = await canFail(worktree, changes.report.tests, deps);
  const held = results.filter(({ failed }) => !failed);
  if (held.length > 0) {
    return { ok: false, reason: `can-fail: ${held.map(({ name, reason }) => `"${name}": ${reason ?? "did not fail"}`).join("; ")}`, canFail: results };
  }
  return { ok: true, checks: { allowedPaths: true, passingRuns: REQUIRED_RUNS, canFail: true }, canFail: results };
}
