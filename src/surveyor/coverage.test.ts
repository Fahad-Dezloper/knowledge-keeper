import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { lineCoverage, matchesSource, readV8Coverage, type CoverageMap } from "./coverage.ts";
import { listFunctions } from "./functions.ts";

const LIB = `export function pick(value) {
  if (value > 0) {
    return "positive";
  }
  return "other";
}

export function never() {
  return 1;
}
`;

let dir: string;
let map: CoverageMap;

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "kk-cov-")));
  writeFileSync(join(dir, "lib.mjs"), LIB);
  writeFileSync(join(dir, "run.mjs"), `import { pick } from "./lib.mjs";\npick(-1);\n`);
  // A real V8 run, as the target's tests produce one.
  execFileSync(process.execPath, ["run.mjs"], { cwd: dir, env: { ...process.env, NODE_V8_COVERAGE: join(dir, "cov") } });
  map = readV8Coverage(join(dir, "cov"), dir);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

it("maps V8 counts to the lines of each function", () => {
  const source = readFileSync(join(dir, "lib.mjs"), "utf8");
  const entries = map.get("lib.mjs");
  expect(matchesSource(entries, source.length)).toBe(true);
  const [pick, never] = listFunctions(source, "lib.mjs");
  // Lines 1, 2, 5 and 6 ran; 3 and 4 are the branch that did not.
  expect(lineCoverage(entries, source.length, pick?.codeLineStarts ?? [])).toBeCloseTo(4 / 6);
  expect(lineCoverage(entries, source.length, never?.codeLineStarts ?? [])).toBe(0);
});

it("leaves coverage out when the data does not match the source", () => {
  const entries = map.get("lib.mjs");
  const longer = `${LIB}// changed after the tests ran\n`;
  expect(matchesSource(entries, longer.length)).toBe(false);
  expect(lineCoverage(entries, LIB.length - 10, [0])).toBeUndefined();
  expect(lineCoverage(undefined, LIB.length, [0])).toBeUndefined();
  expect(map.has("run.mjs")).toBe(true);
  expect([...map.keys()].some((path) => path.startsWith("node:") || path.startsWith("/"))).toBe(false);
});
