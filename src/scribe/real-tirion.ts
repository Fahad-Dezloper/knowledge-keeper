/**
 * The Scribe: headless Tirion under Omega's SubagentSupervisor, in the item's own worktree, with spike 7's
 * setup. What it did is read from git and the result file, never from its exit code alone.
 */
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { createShellSubagentProfile, LocalSandbox, SubagentSupervisor } from "@future-agi/omega-core";
import { runCommand, type RunCommand } from "../command.ts";
import { RUN_TOKEN_VARIABLE } from "../processes.ts";
import type { TirionPort, TirionRequest } from "../ports.ts";
import type { ChangeSet } from "../schemas.ts";
import { readTirionResult } from "../tirion-result.ts";
import { detectUsageLimit, parseScribeAnswer } from "./report.ts";
import { expandHome, TIRION, TIRION_NEEDS, tirionArgs } from "./tirion-profile.ts";
import { changedSince, commitAll } from "./worktree.ts";

/** Spike 7: the model's host only. A shell command can reach nothing else. */
export const MODEL_HOSTS = ["api.anthropic.com"] as const;
/** SPEC section 7: 20 minutes per Tirion call. */
export const TIRION_TIMEOUT_SECONDS = 20 * 60;

export interface RealTirionOptions {
  readonly worktreeFor: (itemId: string) => string;
  /** Result files live here, outside the worktree, so they never count as a changed file. */
  readonly stateDir: string;
  /** HOME and USER for the sign-in, PATH for git, node and npm. Nothing else reaches Tirion. */
  readonly env: { readonly HOME: string; readonly USER: string; readonly PATH: string };
  readonly tirion?: string;
  readonly run?: RunCommand;
  readonly timeoutSeconds?: number;
  readonly maxModelRequests?: number;
}

export const resultPathFor = (stateDir: string, { itemId, round }: Pick<TirionRequest, "itemId" | "round">): string =>
  join(stateDir, itemId, `tirion-result-${String(round)}.json`);

/** SPEC rules 6 and 9: the only variables Tirion may get. The run token lets the process registry find it. */
export const TIRION_ENV_ALLOWED: readonly string[] = ["HOME", "USER", "PATH", RUN_TOKEN_VARIABLE];

/**
 * The environment Tirion starts with, refused when it holds anything beyond `TIRION_ENV_ALLOWED`. With no
 * GitHub, SonarQube or model token, Tirion cannot change issues, pull requests or the quality gate.
 */
export function scribeEnv(base: Readonly<Record<string, string>>, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  const env = { ...base, ...extra };
  const refused = Object.keys(env).filter((name) => !TIRION_ENV_ALLOWED.includes(name));
  if (refused.length > 0) throw new Error(`Refusing to start Tirion with ${refused.join(", ")} in its environment: only ${TIRION_ENV_ALLOWED.join(", ")} may reach it`);
  return env;
}

/** Omega's LocalSandbox copies PATH, HOME and temp variables from this process, so they are swapped while it starts. */
async function withProcessEnv<T>(env: Record<string, string>, work: () => Promise<T>): Promise<T> {
  const host = process.env;
  process.env = { ...env };
  try {
    return await work();
  } finally {
    process.env = host;
  }
}

export function createRealTirion(options: RealTirionOptions): TirionPort {
  const run = options.run ?? runCommand;
  const timeoutSeconds = options.timeoutSeconds ?? TIRION_TIMEOUT_SECONDS;
  return {
    run: async (request, extraEnv) => {
      const worktree = options.worktreeFor(request.itemId);
      const resultPath = resultPathFor(options.stateDir, request);
      mkdirSync(dirname(resultPath), { recursive: true });
      // A result left by an earlier, killed run must never be read as this run's result.
      rmSync(resultPath, { force: true });
      const env = scribeEnv(options.env, extraEnv);
      const sandbox = await withProcessEnv(
        env,
        () =>
          Promise.resolve(
            new LocalSandbox({
              mode: "local",
              root: worktree,
              inheritEnv: false,
              env,
              confineShell: "required",
              extraWritablePaths: [...TIRION_NEEDS.writable.map(expandHome), dirname(resultPath)],
              kernelReadableProtectedPaths: TIRION_NEEDS.readable.map(expandHome),
              network: "egress",
              egressAllowlist: [...MODEL_HOSTS],
            }),
          ),
      );
      const supervisor = new SubagentSupervisor();
      try {
        const args = tirionArgs({
          resultFile: resultPath,
          maxModelRequests: options.maxModelRequests ?? 80,
          timeoutSeconds,
          extra: ["--session-id", request.sessionId, "--resume-existing", "--shell-sandbox", "external", "--in-process"],
        });
        const session = await withProcessEnv(env, async () => {
          const started = await supervisor.start({
            task: request.prompt,
            profile: createShellSubagentProfile({
              id: "tirion",
              name: "Tirion",
              runtime: "code-agent",
              command: options.tirion ?? TIRION,
              args,
              // Tirion's own timeout first, so it can stop its Claude processes and write its result.
              timeoutMs: (timeoutSeconds + 30) * 1_000,
            }),
            sandbox,
          });
          return started;
        });
        await supervisor.wait(session.id);
      } finally {
        supervisor.dispose();
        await sandbox.dispose();
      }
      const read = readTirionResult(resultPath);
      if (read.kind === "ok") {
        const pause = detectUsageLimit(read.result);
        if (pause !== undefined) throw pause;
      }
    },
    inspect: async (request): Promise<ChangeSet> => {
      const worktree = options.worktreeFor(request.itemId);
      const common = { itemId: request.itemId, sessionId: request.sessionId, baseCommit: request.baseCommit };
      const read = readTirionResult(resultPathFor(options.stateDir, request));
      if (read.kind !== "ok" || read.result.exitCode !== 0) {
        // Missing, partial or failed: unknown. The worktree is left as it is, and the same session continues it.
        const tirionSessionId = read.kind === "ok" && /^sess_[0-9a-f]+$/.test(read.result.sessionId) ? read.result.sessionId : undefined;
        return { ...common, result: "unknown", changedFiles: await changedSince(worktree, request.baseCommit, run), ...(tirionSessionId ? { tirionSessionId } : {}) };
      }
      const { result } = read;
      const headCommit = await commitAll(worktree, `Lock in ${request.itemId} (round ${String(request.round)})`, run);
      const changedFiles = await changedSince(worktree, request.baseCommit, run);
      const model = result.effectiveModel ?? result.configuredModel ?? "unknown";
      if (changedFiles.length === 0) {
        // Tirion said it succeeded and changed nothing. That is not a result (FINDINGS: never trust the exit code).
        return { ...common, result: "unknown", changedFiles, tirionSessionId: result.sessionId, model };
      }
      const report = parseScribeAnswer(result.finalText);
      return { ...common, result: "complete", tirionSessionId: result.sessionId, headCommit, changedFiles, model, ...(report ? { report } : {}) };
    },
  };
}
