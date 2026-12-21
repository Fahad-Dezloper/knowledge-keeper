import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createShellSubagentProfile,
  LocalSandbox,
  SubagentSupervisor,
  type SubagentSessionRecord,
} from "@future-agi/omega-core";
import { FIXED_PATH, findTool } from "../src/fixed-path.ts";
import { expandHome, RESULT_FILE, TIRION, TIRION_NEEDS } from "../src/scribe/tirion-profile.ts";
import { readTirionResult, type TirionResultRead } from "../src/tirion-result.ts";

/** The smallest set spike 1 found now lives with the Scribe; the spikes keep importing it from here. */
export { expandHome, RESULT_FILE, TIRION, TIRION_NEEDS };

export function pickEnv(names: readonly string[]): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const name of names) {
    const value = process.env[name];
    if (value === undefined) throw new Error(`${name} is not set here, so it cannot be passed on`);
    picked[name] = value;
  }
  return picked;
}

/** A throwaway git repository with one empty commit. */
export function createTempRepo(prefix: string): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const git = (...args: string[]): void => {
    execFileSync(findTool("git"), ["-c", "user.name=spike", "-c", "user.email=spike@example.invalid", ...args], { cwd: repo, env: { ...process.env, PATH: FIXED_PATH } });
  };
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  return repo;
}

export interface TirionRunOptions {
  readonly tirion: string;
  readonly repo: string;
  readonly prompt: string;
  readonly extraArgs?: readonly string[];
  /** The whole host environment Omega may pick its minimal set from. Nothing else reaches Tirion. */
  readonly env: Readonly<Record<string, string>>;
  readonly writablePaths: readonly string[];
  /** Credential stores Omega hides by default that Tirion may read. Each one widens what it can see. */
  readonly readableSecrets?: readonly string[];
  readonly timeoutMs?: number;
  /** Omega's network policy for Tirion and everything it starts. Unset means `full`. */
  readonly network?: "full" | "none" | "egress";
  readonly egressAllowlist?: readonly string[];
  /** Called once Tirion has been started, with Omega's own cancel for it. */
  readonly onStarted?: (cancel: (reason: string) => Promise<unknown>) => void;
  /** Called after Omega reports the end and before `dispose()`, which hunts for leftovers itself. */
  readonly beforeDispose?: (session: SubagentSessionRecord) => Promise<void>;
}

export interface TirionRun {
  readonly session: SubagentSessionRecord;
  readonly result: TirionResultRead;
  readonly confinementActive: boolean;
  readonly writableRoots: readonly string[];
  /** Omega's own one-line account of the network setting. */
  readonly network: string | undefined;
}

export const tirionArgs = (extra: readonly string[] = []): string[] => [
  // `--prompt -` reads the task from stdin, which is where Omega writes it. One channel, sent once.
  ...["--prompt", "-", "--format", "result-json", "--result-file", RESULT_FILE],
  ...["--max-model-requests", "12", "--timeout", "240", "--no-subagents"],
  ...extra,
];

/** Runs one headless Tirion under Omega, with macOS confinement required rather than best effort. */
export async function runTirionInOmega(options: TirionRunOptions): Promise<TirionRun> {
  // A result left by an earlier, killed run must never be read as this run's result.
  rmSync(join(options.repo, RESULT_FILE), { force: true });
  const hostEnv = process.env;
  // LocalSandbox copies PATH, HOME and temp variables from the host when `inheritEnv` is false, so
  // leaving one out means hiding it from this process while the child starts.
  process.env = { ...options.env };
  const sandbox = new LocalSandbox({
    mode: "local",
    root: options.repo,
    inheritEnv: false,
    env: options.env,
    confineShell: "required",
    extraWritablePaths: options.writablePaths,
    kernelReadableProtectedPaths: options.readableSecrets ?? [],
    ...(options.network === undefined ? {} : { network: options.network }),
    ...(options.egressAllowlist === undefined ? {} : { egressAllowlist: options.egressAllowlist }),
  });
  const supervisor = new SubagentSupervisor();
  try {
    const started = await supervisor.start({
      task: options.prompt,
      profile: createShellSubagentProfile({
        id: "tirion",
        name: "Tirion",
        runtime: "code-agent",
        command: options.tirion,
        args: tirionArgs(options.extraArgs),
        timeoutMs: options.timeoutMs ?? 260_000,
      }),
      sandbox,
    });
    options.onStarted?.((reason) => supervisor.cancel(started.id, reason));
    const session = await supervisor.wait(started.id);
    await options.beforeDispose?.(session);
    const { shell, network } = sandbox.describeConfinement();
    return {
      session,
      result: readTirionResult(join(options.repo, RESULT_FILE)),
      confinementActive: shell.writeConfinement === "enforced",
      writableRoots: shell.writableRoots,
      network: network?.summary,
    };
  } finally {
    process.env = hostEnv;
    supervisor.dispose();
    await sandbox.dispose();
  }
}
