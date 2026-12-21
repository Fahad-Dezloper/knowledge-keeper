import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitFixture, type Author } from "../testing/git-fixture.ts";
import { formatTable } from "./format.ts";
import { slugFor, survey, type SurveyResult } from "./survey.ts";

// Six names of one person. Each joins the others through one rule only.
const MAIN: Author = { name: "Zebulon Quartermaine", email: "zq@old-job.example" };
const MAIN_CASE: Author = { name: "zebulon quartermaine", email: "zq@new-job.example" }; // name, ignoring case
const MAIN_ADDRESS: Author = { name: "Z. Quartermaine", email: "zq@new-job.example" }; // address
const MAIN_MAILMAPPED: Author = { name: "zeb", email: "laptop@zq.example" }; // .mailmap
const MAIN_NOREPLY: Author = { name: "Z Q", email: "777+zquarter@users.noreply.github.com" }; // login = a name below
const MAIN_LOGIN: Author = { name: "zquarter", email: "zq@old-job.example" }; // address
const OTHER: Author = { name: "Ottoline Brightwater", email: "otto@example.invalid" };
const BOT: Author = { name: "renovate[bot]", email: "29139614+renovate[bot]@users.noreply.github.com" };
const NAMES = [MAIN, MAIN_CASE, MAIN_ADDRESS, MAIN_MAILMAPPED, MAIN_NOREPLY, MAIN_LOGIN, OTHER].flatMap(({ name, email }) => [name, email]);

/** `solo` on lines 1-9, with one line per value; `_internal` on lines 11-13. */
const coreFile = (values: readonly number[]): string =>
  `export function solo(a) {\n${values.map((value, i) => `  const x${String(i)} = ${String(value)};`).join("\n")}\n  if (a) return 1;\n  return 2;\n}\n\nexport function _internal() {\n  return 0;\n}\n`;

describe("survey on a real repository", () => {
  const repo = new GitFixture();
  let result: SurveyResult;

  beforeAll(async () => {
    repo.commit(MAIN, "solo", {
      "lib/core.js": coreFile([0, 0, 0, 0, 0]),
      ".mailmap": "Zebulon Quartermaine <zq@old-job.example> zeb <laptop@zq.example>\n",
      "test/ignored.js": "export function notSurveyed() {}\n",
    });
    // Each other name takes over one line of `solo`.
    const values = [0, 0, 0, 0, 0];
    for (const [index, author] of [MAIN_CASE, MAIN_ADDRESS, MAIN_MAILMAPPED, MAIN_NOREPLY, MAIN_LOGIN].entries()) {
      values[index] = index + 1;
      repo.commit(author, `line ${String(index)}`, { "lib/core.js": coreFile(values) });
    }
    // `shared`: two lines by another person, one by a bot, which does not count.
    repo.commit(OTHER, "shared", { "lib/util.js": "export function shared() {\n  return 1;\n}\n" });
    repo.commit(BOT, "bump", { "lib/util.js": "export function shared() {\n  return 2;\n}\n" });
    result = await survey({
      repo: repo.dir,
      coverage: { available: false, reason: "not measured in this test" },
      sonar: { available: true, fileComplexity: new Map([["lib/core.js", 4]]), issues: [{ path: "lib/core.js", line: 6 }, { path: "lib/core.js", line: 11 }] },
    });
  });

  afterAll(() => {
    rmSync(repo.dir, { recursive: true, force: true });
  });

  it("surveys only lib/, at the commit it names", () => {
    expect(result.commit).toBe(repo.git(undefined, "rev-parse", "HEAD").trim());
    expect(result.items.map(({ id }) => id).sort()).toEqual(["core-internal-internal", "core-solo", "util-shared"]);
  });

  it("merges one person's names through .mailmap, case, address and noreply login, and leaves bots out", () => {
    const solo = result.items.find(({ id }) => id === "core-solo");
    expect(solo?.signals.ownershipShare).toBe(1);
    const shared = result.items.find(({ id }) => id === "util-shared");
    expect(shared?.signals.ownershipShare).toBe(1); // two human lines, both by one person
    expect(result.sources.ownership).toMatchObject({ people: 2, botLinesLeftOut: 1 });
  });

  it("scores only measured factors and maps SonarQube issues to functions by line", () => {
    const solo = result.items.find(({ id }) => id === "core-solo");
    expect(solo?.signals).toEqual({ complexity: 2, ownershipShare: 1, openIssues: 1, fileComplexity: 4 });
    expect(solo?.score).toBe(4); // 1 x 2 x (1 + 1), coverage left out
    expect(result.items[0]?.id).toBe("core-solo");
    expect(result.locations["core-solo"]).toEqual({ startLine: 1, endLine: 9 });
    expect(result.sources.coverage).toEqual({ available: false, reason: "not measured in this test", unmatchedFiles: [] });
  });

  it("names no author in the printed table or the result (the Respect rule)", () => {
    const printed = `${formatTable(result, 30)}\n${JSON.stringify(result)}`;
    for (const name of NAMES) expect(printed).not.toContain(name);
    expect(printed).toContain("main author");
  });

  it("says in the table when SonarQube is unavailable", async () => {
    const without = await survey({ repo: repo.dir, coverage: { available: false, reason: "off" }, sonar: { available: false, reason: "project x was not found" } });
    expect(formatTable(without, 5)).toContain("SonarQube: unavailable: project x was not found");
    expect(without.items.every(({ signals }) => signals.openIssues === undefined)).toBe(true);
  });
});

it("makes branch-safe ids, marking internal functions", () => {
  expect(slugFor("lib/plugins/tar.js", "TarPlugin.onEntryDone")).toBe("tar-on-entry-done");
  expect(slugFor("lib/core.js", "Archiver._append")).toBe("core-internal-append");
  expect(slugFor("lib/core.js", "Archiver.append")).toBe("core-append");
  expect(slugFor("lib/_x_.js", "A.__b__")).toBe("x-internal-b");
  expect(slugFor("lib/abc.js", `B.${"x".repeat(47)} y`)).toBe(`abc-${"x".repeat(47)}`);
});
