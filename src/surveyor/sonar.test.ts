import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { readSonar, type SonarData } from "./sonar.ts";

type Handler = (path: string, query: URLSearchParams) => { status: number; body: string };

const KEY = "acme_widgets";
const json = (value: unknown): { status: number; body: string } => ({ status: 200, body: JSON.stringify(value) });
const paging = (total: number, pageIndex = 1): { pageIndex: number; pageSize: number; total: number } => ({ pageIndex, pageSize: 500, total });

/** A fake SonarQube. Records every request, and refuses anything but GET. */
async function serve(handler: Handler): Promise<{ url: string; server: Server; requests: string[] }> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    requests.push(`${request.method ?? "?"} ${url.pathname}?${url.searchParams.toString()}`);
    const answer = request.method === "GET" ? handler(url.pathname, url.searchParams) : { status: 405, body: "" };
    response.writeHead(answer.status, { "content-type": "application/json" }).end(answer.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, server, requests };
}

const healthy: Handler = (path, query) => {
  if (path === "/api/qualitygates/project_status") return json({ projectStatus: { status: "OK" } });
  if (path === "/api/measures/component_tree") {
    return json({
      paging: paging(2),
      components: [
        { path: "lib/core.js", measures: [{ metric: "complexity", value: "120" }] },
        { path: "lib/utils.js", measures: [{ metric: "complexity", value: "9" }] },
      ],
    });
  }
  if (path === "/api/issues/search") {
    const page = Number(query.get("p"));
    const issues = page === 1 ? Array.from({ length: 500 }, () => ({ component: `${KEY}:lib/core.js`, line: 10 })) : [{ component: `${KEY}:lib/utils.js`, line: 3 }, { component: KEY }];
    return json({ paging: paging(502, page), issues });
  }
  return { status: 404, body: "{}" };
};

describe("readSonar", () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.close();
    server = undefined;
  });

  const read = async (handler: Handler): Promise<{ data: SonarData; requests: string[] }> => {
    const fake = await serve(handler);
    server = fake.server;
    const data = await readSonar({ hostUrl: fake.url, organization: "acme", projectKey: KEY, timeoutMs: 2_000 });
    return { data, requests: fake.requests };
  };

  it("reads file complexity and every page of open issues, with GET only and no token", async () => {
    const { data, requests } = await read(healthy);
    if (!data.available) throw new Error(data.reason);
    expect(data.fileComplexity.get("lib/core.js")).toBe(120);
    expect(data.issues).toHaveLength(501);
    expect(data.issues.at(-1)).toEqual({ path: "lib/utils.js", line: 3 });
    expect(requests.every((request) => request.startsWith("GET "))).toBe(true);
    expect(requests.some((request) => request.includes("issues/search") && request.includes("p=2") && request.includes("organization=acme") && request.includes("resolved=false"))).toBe(true);
  });

  it.each<[string, Handler, RegExp]>([
    ["the project is unknown", () => ({ status: 404, body: '{"errors":[{"msg":"not found"}]}' }), /not found/],
    ["the project has never been analysed", (path) => (path.includes("project_status") ? json({ projectStatus: { status: "NONE" } }) : json({ paging: paging(0), components: [] })), /no analysed files yet \(quality gate NONE\)/],
    ["the server fails", () => ({ status: 500, body: "" }), /HTTP 500/],
    ["the answer is not JSON", () => ({ status: 200, body: "<html>" }), /not answer with JSON/],
    ["the answer has an unexpected shape", () => json({ something: "else" }), /unexpected shape/],
  ])("reports unavailable when %s", async (_why, handler, reason) => {
    const { data } = await read(handler);
    expect(data.available).toBe(false);
    if (!data.available) expect(data.reason).toMatch(reason);
  });

  it("reports unavailable when the server cannot be reached", async () => {
    const fake = await serve(healthy);
    fake.server.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const data = await readSonar({ hostUrl: fake.url, organization: "acme", projectKey: KEY, timeoutMs: 2_000 });
    expect(data).toMatchObject({ available: false, reason: expect.stringMatching(/could not be reached/) as unknown });
  });
});
