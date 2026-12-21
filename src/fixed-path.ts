/**
 * Programs the crew runs itself are found in fixed system folders, never through the caller's PATH,
 * so a folder someone can write to cannot put a different `git` in front of the real one.
 */
import { accessSync, constants } from "node:fs";
import { join } from "node:path";

export const FIXED_DIRS: readonly string[] = ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/opt/homebrew/bin", "/usr/local/bin"];

/** A PATH made only of the fixed folders. */
export const FIXED_PATH = FIXED_DIRS.join(":");

/** The absolute path of `name` in the first fixed folder that has it as an executable file. */
export function findTool(name: string, dirs: readonly string[] = FIXED_DIRS): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error(`Not a plain program name: ${JSON.stringify(name)}`);
  for (const dir of dirs) {
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here; try the next folder.
    }
  }
  throw new Error(`${name} was not found in ${dirs.join(":")}`);
}
