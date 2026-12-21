/**
 * One git worktree of the target per item, on the item's fixed branch. Running this again reuses what is
 * there, so a restart never makes a second worktree or moves the branch.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, appendFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { runChecked, runCommand, type RunCommand } from "../command.ts";
import { branchFor } from "../actions.ts";

export interface WorktreeRequest {
  readonly repo: string;
  readonly dir: string;
  readonly itemId: string;
  readonly baseCommit: string;
  /** The item's fixed branch unless a single-item run names another. */
  readonly branch?: string;
  readonly run?: RunCommand;
}

/** The crew's own identity for the commits it makes in a worktree. Never a person's name. */
export const CREW_GIT_ENV = {
  GIT_AUTHOR_NAME: "Knowledge Keeper",
  GIT_AUTHOR_EMAIL: "keeper@knowledge-keeper.invalid",
  GIT_COMMITTER_NAME: "Knowledge Keeper",
  GIT_COMMITTER_EMAIL: "keeper@knowledge-keeper.invalid",
} as const;

export class WorktreeError extends Error {
  override readonly name = "WorktreeError";
}

async function git(run: RunCommand, cwd: string, ...args: string[]): Promise<string> {
  return (await runChecked(run, "git", args, { cwd })).trim();
}

/** `node_modules` is linked from the main clone. The target ignores `node_modules/`, which misses a link, so it is excluded too. */
function linkModules(repo: string, dir: string, commonDir: string): void {
  const modules = join(repo, "node_modules");
  if (!existsSync(modules) || existsSync(join(dir, "node_modules"))) return;
  symlinkSync(realpathSync(modules), join(dir, "node_modules"));
  const exclude = join(commonDir, "info", "exclude");
  const lines = existsSync(exclude) ? readFileSync(exclude, "utf8").split("\n") : [];
  if (!lines.includes("/node_modules")) {
    mkdirSync(dirname(exclude), { recursive: true });
    appendFileSync(exclude, `${lines.length > 0 && lines.at(-1) !== "" ? "\n" : ""}/node_modules\n`);
  }
}

export async function ensureWorktree({ repo, dir, itemId, baseCommit, branch = branchFor(itemId), run = runCommand }: WorktreeRequest): Promise<string> {
  const common = await git(run, repo, "rev-parse", "--git-common-dir");
  const commonDir = isAbsolute(common) ? common : resolve(repo, common);
  if (existsSync(join(dir, ".git"))) {
    const current = await git(run, dir, "rev-parse", "--abbrev-ref", "HEAD");
    if (current !== branch) throw new WorktreeError(`${dir} is on ${current}, not ${branch}`);
    const base = await run("git", ["merge-base", "--is-ancestor", baseCommit, "HEAD"], { cwd: dir });
    if (base.code !== 0) throw new WorktreeError(`${branch} in ${dir} does not start from ${baseCommit.slice(0, 12)}`);
  } else {
    await git(run, repo, "worktree", "prune");
    mkdirSync(dirname(dir), { recursive: true });
    const exists = (await run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo })).code === 0;
    if (exists) await git(run, repo, "worktree", "add", dir, branch);
    else await git(run, repo, "worktree", "add", "-b", branch, dir, baseCommit);
  }
  linkModules(repo, dir, commonDir);
  return realpathSync(dir);
}

/** Every file changed since `baseCommit`, committed or not. */
export async function changedSince(dir: string, baseCommit: string, run: RunCommand = runCommand): Promise<string[]> {
  const committed = (await git(run, dir, "diff", "--name-only", baseCommit, "HEAD")).split("\n");
  const pending = (await runChecked(run, "git", ["status", "--porcelain", "--untracked-files=all", "-z"], { cwd: dir }))
    .split("\0")
    .filter((entry) => entry.length > 3)
    .map((entry) => entry.slice(3));
  return [...new Set([...committed, ...pending].filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

/** Commits whatever the Scribe left, as the crew. Returns the head commit. Committing nothing is fine. */
export async function commitAll(dir: string, message: string, run: RunCommand = runCommand): Promise<string> {
  await runChecked(run, "git", ["add", "-A"], { cwd: dir });
  const staged = await run("git", ["diff", "--cached", "--quiet"], { cwd: dir });
  if (staged.code !== 0) {
    await runChecked(run, "git", ["commit", "-q", "--no-verify", "-m", message], { cwd: dir, env: { ...process.env, ...CREW_GIT_ENV } });
  }
  return git(run, dir, "rev-parse", "HEAD");
}
