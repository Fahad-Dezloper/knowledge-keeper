/**
 * Reads SonarQube's quality gate for one pull request, read-only and with no token. It answers OK or ERROR
 * only for an analysis of the pull request's current head commit; anything else is NONE, which means wait.
 *
 * `api/ce/activity` needs a token, so the analysed commit comes from `api/project_pull_requests/list`, read
 * before and after the gate status, so a new analysis landing in between cannot be mixed up with an old one.
 */
import { z } from "zod";
import type { SonarPort, SonarReading } from "../ports.ts";

export interface SonarGateSettings {
  readonly hostUrl: string;
  readonly projectKey: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

const listSchema = z.object({
  pullRequests: z.array(
    z.object({
      key: z.string(),
      analysisDate: z.string().optional(),
      commit: z.object({ sha: z.string() }).optional(),
      status: z.object({ qualityGateStatus: z.string().optional() }).optional(),
    }),
  ),
});
const statusSchema = z.object({
  projectStatus: z.object({
    status: z.string(),
    conditions: z
      .array(z.object({ status: z.string(), metricKey: z.string(), comparator: z.string().optional(), errorThreshold: z.string().optional(), actualValue: z.string().optional() }))
      .optional(),
  }),
});
const issuesSchema = z.object({
  issues: z.array(z.object({ rule: z.string(), message: z.string(), component: z.string(), line: z.int().optional(), severity: z.string().optional() })),
});

export class SonarUnavailable extends Error {
  override readonly name = "SonarUnavailable";
}

export function createSonarGate(settings: SonarGateSettings): SonarPort {
  const doFetch = settings.fetch ?? fetch;
  const get = async <T>(path: string, params: Record<string, string>, schema: z.ZodType<T>): Promise<T> => {
    const url = new URL(`${settings.hostUrl}/api/${path}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    let response: Response;
    try {
      response = await doFetch(url, { method: "GET", headers: { accept: "application/json" }, signal: AbortSignal.timeout(settings.timeoutMs ?? 20_000) });
    } catch (error) {
      throw new SonarUnavailable(`${path} could not be reached: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) throw new SonarUnavailable(`${path} answered HTTP ${String(response.status)}`);
    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new SonarUnavailable(`${path} gave an answer in an unexpected shape`);
    return parsed.data;
  };
  const { projectKey } = settings;

  return {
    gate: async ({ pullRequest, headCommit }): Promise<SonarReading> => {
      const key = String(pullRequest);
      const waiting = (note: string, analysedCommit?: string): SonarReading => ({
        gate: { status: "NONE", commit: headCommit },
        note,
        failures: [],
        ...(analysedCommit === undefined ? {} : { analysedCommit }),
      });
      let before: z.infer<typeof listSchema>["pullRequests"][number] | undefined;
      let status: z.infer<typeof statusSchema>;
      let after: typeof before;
      try {
        before = (await get("project_pull_requests/list", { project: projectKey }, listSchema)).pullRequests.find((entry) => entry.key === key);
        if (before === undefined) return waiting(`SonarQube lists no analysis of pull request ${key}`);
        const analysed = before.commit?.sha;
        if (analysed === undefined) return waiting(`SonarQube's analysis of pull request ${key} does not say which commit it is for`);
        if (analysed !== headCommit) return waiting(`SonarQube's latest analysis of pull request ${key} is for ${analysed}, not the head ${headCommit}`, analysed);
        status = await get("qualitygates/project_status", { projectKey, pullRequest: key }, statusSchema);
        after = (await get("project_pull_requests/list", { project: projectKey }, listSchema)).pullRequests.find((entry) => entry.key === key);
      } catch (error) {
        if (error instanceof SonarUnavailable) return waiting(`SonarQube is unavailable: ${error.message}`);
        throw error;
      }
      if (after?.commit?.sha !== headCommit || after.analysisDate !== before.analysisDate) return waiting(`A new analysis of pull request ${key} landed while reading it`);
      const result = status.projectStatus.status;
      if (result === "OK") return { gate: { status: "OK", commit: headCommit }, analysedCommit: headCommit, failures: [] };
      if (result !== "ERROR" && result !== "WARN") return waiting(`SonarQube's gate for pull request ${key} is ${result}`, headCommit);
      // Any result but OK fails. The failed conditions and open issues go back to the Scribe as data.
      const failures = (status.projectStatus.conditions ?? [])
        .filter(({ status: conditionStatus }) => conditionStatus !== "OK")
        .map(({ metricKey, actualValue, comparator, errorThreshold }) => `condition ${metricKey}: ${actualValue ?? "?"} (fails when ${comparator ?? "?"} ${errorThreshold ?? "?"})`);
      try {
        const { issues } = await get("issues/search", { componentKeys: projectKey, pullRequest: key, resolved: "false", ps: "100" }, issuesSchema);
        const prefix = `${projectKey}:`;
        failures.push(...issues.map(({ rule, message, component, line }) => `issue ${rule} at ${component.startsWith(prefix) ? component.slice(prefix.length) : component}:${String(line ?? "?")}: ${message}`.slice(0, 1_000)));
      } catch (error) {
        if (!(error instanceof SonarUnavailable)) throw error;
        failures.push(`(open issues could not be read: ${error.message})`);
      }
      return { gate: { status: "ERROR", commit: headCommit }, analysedCommit: headCommit, failures };
    },
  };
}
