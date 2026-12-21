/** Rule 2: Tirion may change `test/**` and `docs/why/**` only. Code decides this from git, never from Tirion's report. */

const TEST = /^test\/[^/].*/;
const WHY_NOTE = /^docs\/why\/[^/]+\.md$/;

export const isAllowedPath = (path: string): boolean => TEST.test(path) || path.startsWith("docs/why/");

/** Why the changed files are refused, or undefined if they hold at least one test, exactly one why-note, and nothing else. */
export function checkAllowedPaths(changed: readonly string[]): string | undefined {
  const outside = changed.filter((path) => !isAllowedPath(path) || path.split("/").includes(".."));
  if (outside.length > 0) return `changed files outside test/ and docs/why/: ${outside.slice(0, 10).join(", ")}`;
  if (!changed.some((path) => TEST.test(path) && /\.(?:c|m)?js$/.test(path))) return "no test file was added under test/";
  const notes = changed.filter((path) => WHY_NOTE.test(path));
  if (notes.length !== 1) return `expected exactly one why-note under docs/why/, found ${String(notes.length)}`;
  const other = changed.filter((path) => path.startsWith("docs/why/") && !WHY_NOTE.test(path));
  if (other.length > 0) return `docs/why/ may hold only the why-note: ${other.join(", ")}`;
  return undefined;
}
