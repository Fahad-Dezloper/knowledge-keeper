import { describe, expect, it } from "vitest";
import { adoptionRefusal, type CommitReader } from "./adopt.ts";

const CHECKED = "a".repeat(40);
const HEAD = "b".repeat(40);
const BASE_TIP = "c".repeat(40);
const OTHER = "d".repeat(40);

function reader(over: { parents?: string[]; fromBase?: string; changed?: string[] } = {}): CommitReader & { compares: string[] } {
  const compares: string[] = [];
  return {
    compares,
    parents: () => Promise.resolve(over.parents ?? [CHECKED, BASE_TIP]),
    compare: (base, head) => {
      compares.push(`${base}...${head}`);
      if (base === "master") return Promise.resolve({ status: over.fromBase ?? "identical", files: [] });
      return Promise.resolve({ status: "ahead", files: over.changed ?? [".github/workflows/sonarcloud.yml", "sonar-project.properties"] });
    },
  };
}

const ask = (r: CommitReader, head = HEAD) => adoptionRefusal(r, { checked: CHECKED, head, baseBranch: "master" });

describe("adopting a pull request's updated head", () => {
  it("adopts a merge of the base branch that leaves test/ and docs/why/ as checked", async () => {
    const r = reader();
    await expect(ask(r)).resolves.toBeUndefined();
    expect(r.compares).toEqual([`master...${BASE_TIP}`, `${CHECKED}...${HEAD}`]);
    await expect(ask(reader({ fromBase: "behind" }))).resolves.toBeUndefined();
  });

  it("needs nothing to adopt the checked commit itself", async () => {
    await expect(ask(reader({ parents: [] }), CHECKED)).resolves.toBeUndefined();
  });

  it.each<[string, Parameters<typeof reader>[0], RegExp]>([
    ["a plain commit on top", { parents: [CHECKED] }, /not a merge commit \(1 parents\)/],
    ["a merge whose first parent is not the checked commit", { parents: [OTHER, CHECKED] }, /first parent is d{40}/],
    ["a merge of a commit that is not in the base branch", { fromBase: "ahead" }, /not in master \(ahead\)/],
    ["a merge of a diverged commit", { fromBase: "diverged" }, /not in master \(diverged\)/],
    ["a merge that changes the item's test", { changed: ["lib/core.js", "test/keeper-core-append.js"] }, /item's own files: test\/keeper-core-append\.js/],
    ["a merge that changes a why-note", { changed: ["docs/why/core-append.md"] }, /docs\/why\/core-append\.md/],
    ["a merge with a climbing path", { changed: ["lib/../x.js"] }, /lib\/\.\.\/x\.js/],
  ])("refuses %s", async (_why, over, reason) => {
    await expect(ask(reader(over))).resolves.toMatch(reason);
  });
});
