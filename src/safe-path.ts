/**
 * Paths that come from outside (command-line arguments, environment variables, model output) are
 * confined to the folders they belong in before any file is read or written.
 */
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

export class PathRefused extends Error {
  override readonly name = "PathRefused";
}

const inside = (root: string, path: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** The deepest part of `path` that exists, with symlinks followed. */
function realExisting(path: string): string {
  let existing = path;
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return existing;
    existing = parent;
  }
  return realpathSync(existing);
}

/**
 * `candidate` resolved against `base`, only if it stays inside `base`: no `..` climbing out, no absolute
 * path elsewhere, and no symlink on the way that leads out. Throws PathRefused otherwise.
 */
export function confinePath(base: string, candidate: string): string {
  if (candidate === "" || candidate.includes("\0")) throw new PathRefused("An empty path or a path with a NUL byte is refused");
  const root = resolve(base);
  const resolved = resolve(root, candidate);
  if (!inside(root, resolved)) throw new PathRefused(`${candidate} is outside ${root}`);
  if (!inside(realExisting(root), realExisting(resolved))) throw new PathRefused(`${candidate} leads outside ${root} through a symlink`);
  return resolved;
}

/** `candidate`, resolved from the current folder, if it is inside one of `bases`. */
export function confineToAny(bases: readonly string[], candidate: string, what: string): string {
  const absolute = resolve(candidate);
  for (const base of bases) {
    try {
      return confinePath(base, absolute);
    } catch (error) {
      if (!(error instanceof PathRefused)) throw error;
    }
  }
  throw new PathRefused(`${what} must be inside ${bases.join(" or ")}, not ${candidate}`);
}

/** A file or folder name with no path in it. */
export function plainName(name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes("..")) throw new PathRefused(`Not a plain name: ${JSON.stringify(name)}`);
  return name;
}

/** A hand-written dossier for `npm run item --dossier`: a .json file in the repository's fixtures/ or the work folder. */
export function confineDossier(candidate: string, repoRoot: string, workDir: string): string {
  const path = confineToAny([join(repoRoot, "fixtures"), workDir], candidate, "--dossier");
  if (!path.endsWith(".json")) throw new PathRefused("--dossier must name a .json file");
  return path;
}

/** Where a runs folder may be: the repository's own `runs/`, or under the temp directory (tests, rehearsals). */
export const runsRoots = (repoRoot: string): readonly string[] => [join(repoRoot, "runs"), tmpdir()];

/** A runs folder from an argument or KEEPER_RUNS_DIR, confined to `runsRoots`. */
export const confineRunsDir = (candidate: string, repoRoot: string = process.cwd()): string => confineToAny(runsRoots(repoRoot), candidate, "The runs folder");
