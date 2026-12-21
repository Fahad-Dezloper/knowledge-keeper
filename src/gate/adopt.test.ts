import { describe, expect, it } from "vitest";
import { adoptionRefusal, type CommitReader } from "./adopt.ts";

const CHECKED = "a".repeat(40);
const HEAD = "b".repeat(40);
const BASE_TIP = "c".repeat(40);
const OTHER = "d".repeat(40);
const SECOND = "e".repeat(40);
const NEWER_TIP = "f".repeat(40);

interface World {
  /** Each commit's parents. */
  readonly parents?: Readonly<Record<string, string[]>>;
  /** How each commit relates to the base branch: "identical" or "behind" when it is in it. */
  readonly inBase?: Readonly<Record<string, string>>;
  readonly changed?: string[];
}

function reader(world: World = {}): CommitReader & { compares: string[] } {
  const compares: string[] = [];
  const parents = world.parents ?? { [HEAD]: [CHECKED, BASE_TIP] };
  return {
    compares,
    parents: (sha) => Promise.resolve(parents[sha] ?? []),
    compare: (base, head) => {
      compares.push(`${base}...${head}`);
      if (base === "master") return Promise.resolve({ status: world.inBase?.[head] ?? "identical", files: [] });
      return Promise.resolve({ status: "ahead", files: world.changed ?? [".github/workflows/sonarcloud.yml", "sonar-project.properties"] });
    },
  };
}

const ask = (r: CommitReader, head = HEAD) => adoptionRefusal(r, { checked: CHECKED, head, baseBranch: "master" });

describe("adopting a pull request's updated head", () => {
  it("adopts a merge of the base branch that leaves test/ and docs/why/ as checked", async () => {
    const r = reader();
    await expect(ask(r)).resolves.toBeUndefined();
    expect(r.compares).toEqual([`master...${BASE_TIP}`, `${CHECKED}...${HEAD}`]);
    await expect(ask(reader({ inBase: { [BASE_TIP]: "behind" } }))).resolves.toBeUndefined();
  });

  it("adopts a second update on top of the first, back to the checked commit", async () => {
    const r = reader({ parents: { [HEAD]: [SECOND, NEWER_TIP], [SECOND]: [CHECKED, BASE_TIP] } });
    await expect(ask(r)).resolves.toBeUndefined();
    expect(r.compares).toEqual([`master...${NEWER_TIP}`, `master...${BASE_TIP}`, `${CHECKED}...${HEAD}`]);
  });

  it("needs nothing to adopt the checked commit itself", async () => {
    await expect(ask(reader({ parents: {} }), CHECKED)).resolves.toBeUndefined();
  });

  it.each<[string, World, RegExp]>([
    ["a plain commit on top", { parents: { [HEAD]: [CHECKED] } }, /b{40} is not a merge commit \(1 parents\)/],
    ["a merge whose first parents never reach the checked commit", { parents: { [HEAD]: [OTHER, BASE_TIP], [OTHER]: [SECOND] } }, /d{40} is not a merge commit \(1 parents\)/],
    ["a plain commit under an update", { parents: { [HEAD]: [SECOND, BASE_TIP], [SECOND]: [CHECKED] } }, /e{40} is not a merge commit/],
    ["a merge of a commit that is not in the base branch", { inBase: { [BASE_TIP]: "ahead" } }, /merges c{40}, which is not in master \(ahead\)/],
    ["a merge of a diverged commit", { inBase: { [BASE_TIP]: "diverged" } }, /not in master \(diverged\)/],
    ["an endless chain of merges", { parents: { [HEAD]: [HEAD, BASE_TIP] } }, /more than 10 merges away/],
    ["a merge that changes the item's test", { changed: ["lib/core.js", "test/keeper-core-append.js"] }, /item's own files: test\/keeper-core-append\.js/],
    ["a merge that changes a why-note", { changed: ["docs/why/core-append.md"] }, /docs\/why\/core-append\.md/],
    ["a merge with a climbing path", { changed: ["lib/../x.js"] }, /lib\/\.\.\/x\.js/],
  ])("refuses %s", async (_why, world, reason) => {
    await expect(ask(reader(world))).resolves.toMatch(reason);
  });
});
