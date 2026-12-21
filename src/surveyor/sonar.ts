/**
 * Read-only SonarQube Web API calls, with no token. Any failure means "unavailable, because ...",
 * and the survey goes on without these numbers.
 */
import { z } from "zod";

export interface SonarSettings {
  readonly hostUrl: string;
  readonly organization: string;
  readonly projectKey: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

export type SonarData =
  | {
      readonly available: true;
      /** Cyclomatic complexity per file, keyed by repository path. */
      readonly fileComplexity: ReadonlyMap<string, number>;
      readonly issues: readonly { readonly path: string; readonly line: number }[];
    }
  | { readonly available: false; readonly reason: string };

const PAGE_SIZE = 500;
const MAX_PAGES = 20;

const pagingSchema = z.object({ pageIndex: z.int(), pageSize: z.int(), total: z.int() });
const treeSchema = z.object({
  paging: pagingSchema,
  components: z.array(
    z.object({
      path: z.string().optional(),
      measures: z.array(z.object({ metric: z.string(), value: z.string().optional() })),
    }),
  ),
});
const issuesSchema = z.object({
  paging: pagingSchema,
  issues: z.array(z.object({ component: z.string(), line: z.int().optional() })),
});
const gateSchema = z.object({ projectStatus: z.object({ status: z.string() }) });

class Unavailable extends Error {}

export async function readSonar(settings: SonarSettings): Promise<SonarData> {
  const doFetch = settings.fetch ?? fetch;
  const get = async <T>(path: string, params: Record<string, string>, schema: z.ZodType<T>): Promise<T> => {
    const url = new URL(`${settings.hostUrl}/api/${path}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    let response: Response;
    try {
      response = await doFetch(url, { method: "GET", headers: { accept: "application/json" }, signal: AbortSignal.timeout(settings.timeoutMs ?? 20_000) });
    } catch (error) {
      throw new Unavailable(`${path} could not be reached: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status === 404) throw new Unavailable(`${path} says project ${settings.projectKey} was not found`);
    if (!response.ok) throw new Unavailable(`${path} answered HTTP ${String(response.status)}`);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new Unavailable(`${path} did not answer with JSON`);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new Unavailable(`${path} gave an answer in an unexpected shape`);
    return parsed.data;
  };

  const pages = async <T extends { paging: { total: number } }>(path: string, params: Record<string, string>, schema: z.ZodType<T>): Promise<T[]> => {
    const all: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const answer = await get(path, { ...params, p: String(page), ps: String(PAGE_SIZE) }, schema);
      all.push(answer);
      if (page * PAGE_SIZE >= answer.paging.total) return all;
    }
    throw new Unavailable(`${path} has more than ${String(MAX_PAGES * PAGE_SIZE)} results`);
  };

  try {
    const { projectKey, organization } = settings;
    const gate = await get("qualitygates/project_status", { projectKey }, gateSchema);
    const tree = await pages("measures/component_tree", { component: projectKey, metricKeys: "complexity", qualifiers: "FIL" }, treeSchema);
    const fileComplexity = new Map<string, number>();
    for (const { path, measures } of tree.flatMap(({ components }) => components)) {
      const value = measures.find(({ metric }) => metric === "complexity")?.value;
      if (path !== undefined && value !== undefined && /^\d+$/.test(value)) fileComplexity.set(path, Number(value));
    }
    if (fileComplexity.size === 0) {
      return { available: false, reason: `project ${projectKey} has no analysed files yet (quality gate ${gate.projectStatus.status})` };
    }
    const found = await pages("issues/search", { componentKeys: projectKey, organization, resolved: "false" }, issuesSchema);
    const prefix = `${projectKey}:`;
    const issues = found
      .flatMap((page) => page.issues)
      .flatMap(({ component, line }) => (component.startsWith(prefix) && line !== undefined ? [{ path: component.slice(prefix.length), line }] : []));
    return { available: true, fileComplexity, issues };
  } catch (error) {
    if (error instanceof Unavailable) return { available: false, reason: error.message };
    throw error;
  }
}
