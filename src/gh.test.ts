import { describe, expect, it } from "vitest";
import type { RunCommand } from "./command.ts";
import { assertReadOnlyGh, GhNotFound, GhReader, GhRefused } from "./gh.ts";

const REPO = "archiverjs/node-archiver";

describe("assertReadOnlyGh", () => {
  it.each([
    ["api", "--method", "GET", `repos/${REPO}/issues/790`],
    ["api", "--method", "GET", `repos/${REPO}/pulls/790`],
    ["api", "--method", "GET", "--paginate", "--slurp", `repos/${REPO}/issues/790/comments?per_page=100`],
    ["api", "--method", "GET", "--paginate", "--slurp", `repos/${REPO}/pulls/790/comments?per_page=100`],
  ])("allows a read: %j", (...argv) => {
    expect(() => {
      assertReadOnlyGh(argv);
    }).not.toThrow();
  });

  it.each<[string, string[]]>([
    ["another command", ["pr", "create", "--title", "x"]],
    ["another command, disguised", ["repo", "--method", "GET", `repos/${REPO}/issues/1`]],
    ["a write method", ["api", "--method", "POST", `repos/${REPO}/issues/1/comments?per_page=100`]],
    ["a write method in lower case", ["api", "--method", "post", `repos/${REPO}/issues/1`]],
    ["no method, which gh turns into POST once a field is given", ["api", `repos/${REPO}/issues/1`]],
    ["a second method after GET", ["api", "--method", "GET", "--method", "PATCH", `repos/${REPO}/issues/1`]],
    ["a field flag", ["api", "--method", "GET", "-f", "body=hi", `repos/${REPO}/issues/1`]],
    ["a raw field flag", ["api", "--method", "GET", "--raw-field", "body=hi", `repos/${REPO}/issues/1`]],
    ["a typed field flag", ["api", "--method", "GET", "-F", "x=1", `repos/${REPO}/issues/1`]],
    ["an input file", ["api", "--method", "GET", "--input", "body.json", `repos/${REPO}/issues/1`]],
    ["a header", ["api", "--method", "GET", "-H", "X-HTTP-Method-Override: DELETE", `repos/${REPO}/issues/1`]],
    ["a path off the list", ["api", "--method", "GET", `repos/${REPO}/merges`]],
    ["a path that climbs", ["api", "--method", "GET", `repos/${REPO}/issues/1/../../../user`]],
    ["GraphQL", ["api", "--method", "GET", "graphql"]],
    ["two paths", ["api", "--method", "GET", `repos/${REPO}/issues/1`, `repos/${REPO}/issues/2`]],
  ])("refuses %s", (_why, argv) => {
    expect(() => {
      assertReadOnlyGh(argv);
    }).toThrow(GhRefused);
  });
});

describe("GhReader", () => {
  it("checks every call before gh starts, and reports a 404 as not found", async () => {
    const seen: string[][] = [];
    const run: RunCommand = (program, args) => {
      seen.push([program, ...args]);
      return Promise.resolve({ code: 1, signal: null, stdout: "", stderr: "gh: Not Found (HTTP 404)" });
    };
    const gh = new GhReader(run);
    await expect(gh.get(`repos/${REPO}/issues/5`)).rejects.toThrow(GhNotFound);
    await expect(gh.get(`repos/${REPO}/issues/5; rm -rf /`)).rejects.toThrow(GhRefused);
    expect(seen).toEqual([["gh", "api", "--method", "GET", `repos/${REPO}/issues/5`]]);
  });

  it("flattens the pages of a paginated answer", async () => {
    const run: RunCommand = () => Promise.resolve({ code: 0, signal: null, stdout: '[[{"body":"a"}],[{"body":"b"}]]', stderr: "" });
    await expect(new GhReader(run).get(`repos/${REPO}/issues/5/comments?per_page=100`, { paginate: true })).resolves.toEqual([{ body: "a" }, { body: "b" }]);
  });
});
