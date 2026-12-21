/** Reads the files Node writes when `NODE_V8_COVERAGE` is set, and turns them into line coverage. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

const v8FileSchema = z.object({
  result: z.array(
    z.object({
      url: z.string(),
      functions: z.array(z.object({ ranges: z.array(z.object({ startOffset: z.int(), endOffset: z.int(), count: z.int() })) })),
    }),
  ),
});

interface Range {
  readonly start: number;
  readonly end: number;
  readonly count: number;
}

/** One entry per process that loaded the file. */
export type CoverageMap = ReadonlyMap<string, readonly (readonly Range[])[]>;

/** Coverage for files under `repo`, keyed by path relative to it. Files outside it are skipped. */
export function readV8Coverage(dir: string, repo: string): CoverageMap {
  const prefix = `${pathToFileURL(repo).href}/`;
  const map = new Map<string, Range[][]>();
  if (!existsSync(dir)) return map;
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".json"))) {
    const parsed = v8FileSchema.safeParse(JSON.parse(readFileSync(join(dir, name), "utf8")));
    if (!parsed.success) continue;
    for (const script of parsed.data.result) {
      if (!script.url.startsWith(prefix)) continue;
      const path = decodeURIComponent(script.url.slice(prefix.length));
      const ranges = script.functions.flatMap(({ ranges: list }) => list.map(({ startOffset, endOffset, count }) => ({ start: startOffset, end: endOffset, count })));
      map.set(path, [...(map.get(path) ?? []), ranges]);
    }
  }
  return map;
}

/** The innermost range around `offset` decides whether that code ran. */
function ran(ranges: readonly Range[], offset: number): boolean | undefined {
  let best: Range | undefined;
  for (const range of ranges) {
    if (range.start <= offset && offset < range.end && (best === undefined || range.end - range.start < best.end - best.start)) best = range;
  }
  return best === undefined ? undefined : best.count > 0;
}

/**
 * The share of a function's code lines that ran in any process, or undefined if the data cannot be
 * matched to this source: no entry for the file, or ranges past its end.
 */
export function lineCoverage(entries: readonly (readonly Range[])[] | undefined, sourceLength: number, lineStarts: readonly number[]): number | undefined {
  if (entries === undefined || entries.length === 0 || lineStarts.length === 0) return undefined;
  if (entries.some((ranges) => ranges.some(({ end }) => end > sourceLength))) return undefined;
  let covered = 0;
  for (const offset of lineStarts) {
    const results = entries.map((ranges) => ran(ranges, offset));
    if (results.every((result) => result === undefined)) return undefined;
    if (results.includes(true)) covered += 1;
  }
  return covered / lineStarts.length;
}

/** Does `entries` match this source? A mismatch means the tests ran on other code. */
export const matchesSource = (entries: readonly (readonly Range[])[] | undefined, sourceLength: number): boolean =>
  entries !== undefined && entries.length > 0 && entries.every((ranges) => ranges.some(({ start, end }) => start === 0 && end === sourceLength));
