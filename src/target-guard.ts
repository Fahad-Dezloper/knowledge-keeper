/**
 * The crew writes to one repository only: our fork. These checks run before every push, pull request and
 * merge, and refuse when the target clone or a pull request points anywhere else, the upstream above all.
 */
import { runChecked, runCommand, type RunCommand } from "./command.ts";

export class ForkGuardError extends Error {
  override readonly name = "ForkGuardError";
}

const URL_FORMS = [
  /^https:\/\/(?:[^@/]+@)?github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i,
  /^ssh:\/\/git@github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i,
  /^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/i,
];

/** `owner/name` for a GitHub remote URL, or undefined for anything else. */
export function repoOfUrl(url: string): string | undefined {
  for (const form of URL_FORMS) {
    const repo = form.exec(url)?.[1];
    if (repo !== undefined) return repo;
  }
  return undefined;
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Throws unless every fetch and push URL in `git remote -v` output is the fork. */
export function assertForkOnly(remoteOutput: string, fork: string): void {
  const lines = remoteOutput.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (lines.length === 0) throw new ForkGuardError("The target clone has no remote; expected only the fork");
  for (const line of lines) {
    const [name = "", url = ""] = line.split(/\s+/);
    const repo = repoOfUrl(url);
    if (repo === undefined) throw new ForkGuardError(`Remote ${name} is not a GitHub repository we know: refusing to run`);
    if (repo.toLowerCase().startsWith("archiverjs/")) throw new ForkGuardError(`Remote ${name} points at the upstream ${repo}: refusing to run`);
    if (!same(repo, fork)) throw new ForkGuardError(`Remote ${name} points at ${repo}, not the fork ${fork}: refusing to run`);
  }
}

/** The parts of a pull request the guard reads, as GitHub's REST API returns them. */
export interface PullRepos {
  readonly base: { readonly ref: string; readonly repo: { readonly full_name: string } | null };
  readonly head: { readonly repo: { readonly full_name: string } | null };
}

/** Throws unless the pull request goes from the fork into the fork's base branch. */
export function assertPullInFork(pull: PullRepos, fork: string, baseBranch: string): void {
  const base = pull.base.repo?.full_name;
  const head = pull.head.repo?.full_name;
  if (base === undefined || !same(base, fork)) throw new ForkGuardError(`The pull request's base is ${base ?? "unknown"}, not the fork ${fork}`);
  if (head === undefined || !same(head, fork)) throw new ForkGuardError(`The pull request comes from ${head ?? "a deleted repository"}, not the fork ${fork}`);
  if (pull.base.ref !== baseBranch) throw new ForkGuardError(`The pull request goes into ${pull.base.ref}, not ${baseBranch}`);
}

/**
 * Reads the target clone's remotes and refuses unless all are the fork. A `url.*.insteadOf` rule could
 * send a push meant for the fork somewhere else, so any such rule is refused too.
 */
export async function guardTargetClone(targetDir: string, fork: string, run: RunCommand = runCommand): Promise<void> {
  assertForkOnly(await runChecked(run, "git", ["remote", "-v"], { cwd: targetDir }), fork);
  const rewrites = await run("git", ["config", "--get-regexp", String.raw`^url\..*\.(insteadof|pushinsteadof)$`], { cwd: targetDir });
  // git config exits 1 when nothing matches.
  if (rewrites.code === 0 && rewrites.stdout.trim() !== "") throw new ForkGuardError("A url.*.insteadOf rule could rewrite where pushes go: refusing to run");
  if (rewrites.code !== 0 && rewrites.code !== 1) throw new ForkGuardError("Could not read the target clone's git config");
}
