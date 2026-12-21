import { describe, expect, it } from "vitest";
import { createSonarGate } from "./sonar-gate.ts";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const PROJECT = "Fahad-Dezloper_node-archiver";

type Answer = { status?: number; body: unknown } | Error;

/** A fake SonarQube: each API path answers from its own list, in order; the last answer repeats. */
function fakeSonar(answers: Record<string, Answer[]>) {
  const seen: string[] = [];
  const fetchFake = ((input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push(`${init?.method ?? "?"} ${url.pathname}?${url.searchParams.toString()}`);
    const list = answers[url.pathname.replace("/api/", "")] ?? [{ status: 404, body: {} }];
    const answer = (list.length > 1 ? list.shift() : list[0]) ?? { status: 500, body: {} };
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 }));
  }) as typeof fetch;
  return { seen, sonar: createSonarGate({ hostUrl: "https://sonarcloud.io", projectKey: PROJECT, fetch: fetchFake }) };
}

const listed = (sha: string | undefined, analysisDate = "2026-12-21T10:00:00+0000") => ({
  body: { pullRequests: [{ key: "4", analysisDate, ...(sha === undefined ? {} : { commit: { sha } }) }, { key: "3", commit: { sha: HEAD } }] },
});
const gate = (status: string, conditions: unknown[] = []) => ({ body: { projectStatus: { status, conditions } } });

describe("the SonarQube gate for a pull request", () => {
  it("is OK only for an analysis of the head commit, read with GET and no token", async () => {
    const { sonar, seen } = fakeSonar({ "project_pull_requests/list": [listed(HEAD)], "qualitygates/project_status": [gate("OK")] });
    await expect(sonar.gate({ pullRequest: 4, headCommit: HEAD })).resolves.toEqual({ gate: { status: "OK", commit: HEAD }, analysedCommit: HEAD, failures: [] });
    expect(seen).toEqual([
      `GET /api/project_pull_requests/list?project=${PROJECT}`,
      `GET /api/qualitygates/project_status?projectKey=${PROJECT}&pullRequest=4`,
      `GET /api/project_pull_requests/list?project=${PROJECT}`,
    ]);
  });

  it.each<[string, Record<string, Answer[]>, RegExp]>([
    ["no analysis of the pull request yet", { "project_pull_requests/list": [{ body: { pullRequests: [] } }] }, /lists no analysis/],
    ["an analysis of an older commit, even if its gate is OK", { "project_pull_requests/list": [listed(OLD)], "qualitygates/project_status": [gate("OK")] }, /is for b{40}, not the head/],
    ["an analysis that does not name its commit", { "project_pull_requests/list": [listed(undefined)] }, /does not say which commit/],
    ["a gate of NONE", { "project_pull_requests/list": [listed(HEAD)], "qualitygates/project_status": [gate("NONE")] }, /is NONE/],
    ["a new analysis between the two reads", { "project_pull_requests/list": [listed(HEAD), listed(HEAD, "2026-12-21T11:00:00+0000")], "qualitygates/project_status": [gate("OK")] }, /landed while reading/],
    ["an HTTP error", { "project_pull_requests/list": [{ status: 503, body: {} }] }, /unavailable: .*HTTP 503/],
    ["a network failure", { "project_pull_requests/list": [new Error("offline")] }, /could not be reached: offline/],
    ["an answer in another shape", { "project_pull_requests/list": [{ body: { nope: true } }] }, /unexpected shape/],
  ])("waits, never passes, on %s", async (_why, answers, note) => {
    const reading = await fakeSonar(answers).sonar.gate({ pullRequest: 4, headCommit: HEAD });
    expect(reading.gate).toEqual({ status: "NONE", commit: HEAD });
    expect(reading.note).toMatch(note);
  });

  it("fails on ERROR and brings back the failed conditions and open issues as data", async () => {
    const { sonar } = fakeSonar({
      "project_pull_requests/list": [listed(HEAD)],
      "qualitygates/project_status": [gate("ERROR", [{ status: "ERROR", metricKey: "new_duplicated_lines_density", comparator: "GT", errorThreshold: "3", actualValue: "12.5" }, { status: "OK", metricKey: "new_coverage" }])],
      "issues/search": [{ body: { issues: [{ rule: "javascript:S1481", message: "Remove this unused variable.", component: `${PROJECT}:test/keeper-x.js`, line: 9 }] } }],
    });
    await expect(sonar.gate({ pullRequest: 4, headCommit: HEAD })).resolves.toEqual({
      gate: { status: "ERROR", commit: HEAD },
      analysedCommit: HEAD,
      failures: ["condition new_duplicated_lines_density: 12.5 (fails when GT 3)", "issue javascript:S1481 at test/keeper-x.js:9: Remove this unused variable."],
    });
  });

  it("still fails when the issues cannot be read", async () => {
    const { sonar } = fakeSonar({ "project_pull_requests/list": [listed(HEAD)], "qualitygates/project_status": [gate("ERROR")], "issues/search": [{ status: 401, body: {} }] });
    const reading = await sonar.gate({ pullRequest: 4, headCommit: HEAD });
    expect(reading.gate.status).toBe("ERROR");
    expect(reading.failures).toEqual(["(open issues could not be read: issues/search answered HTTP 401)"]);
  });
});
