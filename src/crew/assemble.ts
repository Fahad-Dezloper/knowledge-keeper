/**
 * Builds the crew's ports and one item's workflow steps, for `npm run item` and for the night alike.
 *
 * `real` mode uses the target clone, the live Historian and Skeptic, headless Tirion and, with `publish`, the
 * Gatekeeper's real GitHub, CI and SonarQube ports. `fake` mode (only with `KEEPER_FAKES=1` and a runs folder
 * under the temp directory) uses the file-backed fakes for GitHub, CI and SonarQube, a scripted Historian and
 * Skeptic, and a real child-process fake Tirion that the process registry tracks like the real one.
 */
import { mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import type { TraceSink } from "@future-agi/omega-core";
import { runChecks } from "../checks/run-checks.ts";
import { runChecked, runCommand } from "../command.ts";
import type { KeeperConfig } from "../config.ts";
import { collectEvidence, type Evidence } from "../evidence/collect.ts";
import type { Source } from "../evidence/sources.ts";
import type { Clock, GateTiming } from "../gate/gatekeeper.ts";
import { createCiPort, createGitHubPort, createGitPort } from "../gate/github-ports.ts";
import { adoptionRefusal } from "../gate/adopt.ts";
import { createSonarGate } from "../gate/sonar-gate.ts";
import { GhReader } from "../gh.ts";
import { GitHubWriter } from "../gh-writer.ts";
import { createItemSteps, type ItemSteps } from "../item/workflow.ts";
import { createModelProviders, type LiveModelConfig } from "../model-config.ts";
import type { Night } from "../night.ts";
import type { Ports } from "../ports.ts";
import type { VerifiedDossier, WorkItem } from "../schemas.ts";
import { createRealTirion } from "../scribe/real-tirion.ts";
import { ensureWorktree } from "../scribe/worktree.ts";
import { fakeChecks, fakeDossier, fakeSources, fakeVerdicts } from "../testing/fake-night.ts";
import { createFakePorts, readCalls } from "../testing/fakes.ts";
import { scriptedCrew } from "../testing/scripted-crew.ts";
import { investigate } from "./investigate.ts";
import type { InvestigationInput } from "./packet.ts";

export type CrewMode = "real" | "fake";
export type Location = { readonly startLine: number; readonly endLine: number };
type Track = <T>(itemId: string, work: (env: Readonly<Record<string, string>>) => Promise<T>) => Promise<T>;

export const FAKE_GATE_TIMING: GateTiming = { ciAppearMs: 3_000, ciWaitMs: 3_000, sonarWaitMs: 3_000, pollMs: 50 };

/** Fake mode is refused unless asked for and confined to a runs folder under the temp directory. */
export function fakeModeAllowed(env: NodeJS.ProcessEnv, runsDir: string): boolean {
  if (env["KEEPER_FAKES"] !== "1") return false;
  const real = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  const temp = real(tmpdir());
  // The runs folder may not exist yet: resolve its nearest existing parent.
  let probe = resolve(runsDir);
  const rest: string[] = [];
  for (;;) {
    try {
      probe = join(realpathSync(probe), ...rest);
      break;
    } catch {
      const parent = dirname(probe);
      if (parent === probe) break;
      rest.unshift(probe.slice(parent.length + 1));
      probe = parent;
    }
  }
  const inside = relative(temp, probe);
  return inside !== "" && !inside.startsWith("..") && !isAbsolute(inside);
}

export interface CrewOptions {
  readonly mode: CrewMode;
  readonly config: KeeperConfig;
  /** With false, real mode refuses every push, pull request, merge, CI and SonarQube call. */
  readonly publish: boolean;
  /** The live models. Missing only for a hand-written dossier. */
  readonly live?: LiveModelConfig;
  readonly claudePath?: string;
  /** Runs work under the night's process registry. Called only once the night is open. */
  readonly track: Track;
  /** Added to each worktree folder name: `npm run item --round 2` uses `-round-2`. */
  readonly worktreeSuffix?: string;
  /** Omega trace sink for the investigation's runtime. */
  readonly trace?: TraceSink;
  /** Fake mode: where the fakes keep their state, and what the fake Tirion and the models do. */
  readonly fake?: { readonly world: string; readonly tirionSleepMs?: number; readonly plant?: string };
}

export interface Crew {
  readonly mode: CrewMode;
  readonly ports: Ports;
  /** Real mode only: the read-only GitHub reader and the allow-listed writer, for reports. */
  readonly gh?: GhReader;
  readonly writer?: GitHubWriter;
  /** Real mode with --publish only: why the gate may not adopt a pull request's updated head, if it may not. */
  readonly adoptHead?: (checked: string, head: string) => Promise<string | undefined>;
  readonly worktreeFor: (key: string) => string;
  readonly gateTiming: GateTiming;
  /** The item a ledger key (an item id, or an item id with `-retry`) works on. */
  readonly register: (key: string, item: WorkItem, location: Location) => void;
  readonly sources: (item: WorkItem, location: Location) => Promise<readonly Source[]>;
}

const nodeBin = dirname(process.execPath);
const PATH = [nodeBin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");

export function createCrew(options: CrewOptions): Crew {
  const known = new Map<string, { readonly item: WorkItem; readonly location: Location }>();
  const register = (key: string, item: WorkItem, location: Location): void => {
    known.set(key, { item, location });
  };
  const lookup = (key: string): { readonly item: WorkItem; readonly location: Location } => {
    const found = known.get(key);
    if (found === undefined) throw new Error(`No item is registered for ${key}`);
    return found;
  };
  return options.mode === "fake" ? fakeCrew(options, register, lookup) : realCrew(options, register, lookup);
}

function fakeCrew(options: CrewOptions, register: Crew["register"], lookup: (key: string) => { readonly item: WorkItem; readonly location: Location }): Crew {
  const world = options.fake?.world;
  if (world === undefined) throw new Error("Fake mode needs a world folder");
  const plant = options.fake?.plant ?? "";
  const flags = ["--why", ...(options.fake?.tirionSleepMs === undefined ? [] : [`--sleep=${String(options.fake.tirionSleepMs)}`])];
  const base = createFakePorts(world, { tirionFlags: flags });
  const ports: Ports = {
    ...base,
    github: {
      ...base.github,
      // As GitHub would list them: the tests and the why-note the fake Scribe wrote.
      pullFiles: async (number) => {
        // The fakes number pull requests in the order they were opened.
        const opened = readCalls(world).filter((call) => call.kind === "open-pr");
        const branch = opened[number - 1]?.branch;
        if (branch === undefined) return [];
        const tests = await base.github.pullFiles(number);
        return [...tests, `docs/why/${branch.replace(/^keeper\//, "")}.md`];
      },
    },
    investigator: {
      investigate: async (key) => {
        const { item, location } = lookup(key);
        const sources = fakeSources(item);
        const input: InvestigationInput = { item, code: { ...location, text: "function fake() {}" }, sources };
        const crew = scriptedCrew(fakeDossier(item, plant), [fakeVerdicts]);
        const result = await investigate(input, crew, options.trace === undefined ? {} : { trace: options.trace });
        return { ...result, handoffChain: [...result.handoffChain] };
      },
    },
  };
  return {
    mode: "fake",
    ports,
    worktreeFor: (key) => join(world, "worktrees", `${key}${options.worktreeSuffix ?? ""}`),
    gateTiming: FAKE_GATE_TIMING,
    register,
    sources: (item) => Promise.resolve(fakeSources(item)),
  };
}

function realCrew(options: CrewOptions, register: Crew["register"], lookup: (key: string) => { readonly item: WorkItem; readonly location: Location }): Crew {
  const { config, publish, live } = options;
  const gh = new GhReader();
  const evidence = new Map<string, Promise<Evidence>>();
  const gather = (item: WorkItem, location: Location): Promise<Evidence> => {
    const cacheKey = `${item.id}@${item.baseCommit}`;
    let found = evidence.get(cacheKey);
    if (found === undefined) {
      found = collectEvidence(
        { file: item.file, startLine: location.startLine, endLine: location.endLine, commit: item.baseCommit },
        { repo: config.targetDir, cacheDir: join(config.workDir, "cache"), upstreamRepo: config.upstreamRepo, gh },
      );
      found.catch(() => evidence.delete(cacheKey));
      evidence.set(cacheKey, found);
    }
    return found;
  };
  const sources = async (item: WorkItem, location: Location): Promise<readonly Source[]> => {
    const { commits, threads } = await gather(item, location);
    return [...commits, ...threads];
  };
  const worktreeFor = (key: string): string => join(config.workDir, "worktrees", `${key}${options.worktreeSuffix ?? ""}`);
  const HOME = process.env["HOME"] ?? "";
  const USER = process.env["USER"] ?? "";
  const refuse = (what: string) => (): never => {
    throw new Error(`npm run item never ${what}`);
  };
  const writer = new GitHubWriter({ fork: config.fork.repo, baseBranch: config.fork.baseBranch, targetDir: config.targetDir });
  const outside: Pick<Ports, "git" | "github" | "sonar" | "ci"> = publish
    ? { git: createGitPort(writer), github: createGitHubPort(writer), ci: createCiPort(writer, config.gate.requiredChecks), sonar: createSonarGate({ hostUrl: config.sonar.hostUrl, projectKey: config.sonar.projectKey }) }
    : {
        git: { remoteHead: refuse("reads remote branches without --publish"), push: refuse("pushes without --publish") },
        github: { pullRequests: refuse("looks up pull requests without --publish"), openPullRequest: refuse("opens pull requests without --publish"), merge: refuse("merges without --publish"), pullFiles: refuse("reads pull requests without --publish") },
        sonar: { gate: refuse("polls the quality gate without --publish") },
        ci: { checks: refuse("reads CI without --publish") },
      };
  const ports: Ports = {
    ...outside,
    tirion: createRealTirion({ worktreeFor, stateDir: join(config.workDir, "scribe"), env: { HOME, USER, PATH } }),
    investigator: {
      investigate: async (key) => {
        if (live === undefined) throw new Error("No model is configured");
        const { item, location } = lookup(key);
        const text = await runChecked(runCommand, "git", ["show", `${item.baseCommit}:${item.file}`], { cwd: config.targetDir });
        const input: InvestigationInput = {
          item,
          code: { startLine: location.startLine, endLine: location.endLine, text: text.split("\n").slice(location.startLine - 1, location.endLine).join("\n") },
          sources: await sources(item, location),
        };
        const providers = createModelProviders(live, {
          ...(options.claudePath === undefined ? {} : { claudePath: options.claudePath }),
          hostEnv: process.env,
          // Each `claude` child runs under the process registry, like Tirion.
          track: (work) => options.track(key, work),
        });
        const result = await investigate(input, providers, options.trace === undefined ? {} : { trace: options.trace });
        return { ...result, handoffChain: [...result.handoffChain] };
      },
    },
  };
  const adoptHead = publish ? (checked: string, head: string) => adoptionRefusal(writer, { checked, head, baseBranch: config.fork.baseBranch }) : undefined;
  return { mode: "real", ports, gh, writer, worktreeFor, gateTiming: config.gate, register, sources, ...(adoptHead === undefined ? {} : { adoptHead }) };
}

export interface ItemOptions {
  readonly night: Pick<Night, "ledger" | "context" | "checkpoints">;
  readonly publish: boolean;
  /** The Scribe's first round. 1 unless a single-item run asks for another. */
  readonly round?: number;
  /** The id actions, sessions, branches and worktrees use. The item's own id unless this is a retry. */
  readonly key?: string;
  readonly fixedDossier?: VerifiedDossier;
  /** The Gatekeeper's clock: the night stops a wait at its deadline. */
  readonly clock?: Clock;
  readonly report?: (line: string) => void;
  /** A gate-only retry of a parked item with an open pull request: the finished run's last bag. */
  readonly retryGateFrom?: Readonly<Record<string, unknown>>;
}

export interface AssembledItem {
  readonly ports: Ports;
  readonly steps: ItemSteps;
}

export function assembleItem(crew: Crew, options: CrewOptions, item: WorkItem, location: Location, itemOptions: ItemOptions): AssembledItem {
  const key = itemOptions.key ?? item.id;
  crew.register(key, item, location);
  const { live } = options;
  const suffix = options.worktreeSuffix ?? "";
  const models =
    itemOptions.fixedDossier !== undefined
      ? { historian: "hand-written", skeptic: "hand-written" }
      : crew.mode === "fake"
        ? { historian: "scripted-historian", skeptic: "scripted-skeptic" }
        : live === undefined
          ? { historian: "?", skeptic: "?" }
          : live.route === "claude-code"
            ? { historian: `claude-code:${live.historian}`, skeptic: `claude-code:${live.skeptic}` }
            : { historian: live.historian, skeptic: live.skeptic };
  const prepareWorktree =
    crew.mode === "fake"
      ? (): Promise<string> => Promise.resolve(crew.worktreeFor(key))
      : (selected: WorkItem): Promise<string> =>
          ensureWorktree({ repo: options.config.targetDir, dir: crew.worktreeFor(key), itemId: selected.id, baseCommit: selected.baseCommit, branch: `keeper/${key}${suffix}` });
  const checks =
    crew.mode === "fake"
      ? (_changes: unknown, worktree: string) => {
          mkdirSync(worktree, { recursive: true });
          return fakeChecks(worktree);
        }
      : (changes: Parameters<typeof runChecks>[0], worktree: string) => runChecks(changes, worktree, { run: runCommand, env: { PATH, HOME: process.env["HOME"] ?? "" }, scratchRoot: tmpdir() });
  const steps = createItemSteps({
    itemId: item.id,
    key,
    night: itemOptions.night,
    sonar: crew.ports.sonar,
    ci: crew.ports.ci,
    gate: {
      timing: crew.gateTiming,
      ...(itemOptions.clock === undefined ? {} : { clock: itemOptions.clock }),
      ...(itemOptions.report === undefined ? {} : { report: itemOptions.report }),
    },
    loadItem: () => item,
    sources: (selected) => (selected.id === item.id ? crew.sources(item, location) : Promise.reject(new Error("unexpected item"))),
    models,
    prepareWorktree,
    round: itemOptions.round ?? 1,
    checks,
    publish: itemOptions.publish,
    ...(crew.adoptHead === undefined ? {} : { adoptHead: crew.adoptHead }),
    ...(itemOptions.retryGateFrom === undefined ? {} : { retryGateFrom: itemOptions.retryGateFrom }),
    ...(itemOptions.fixedDossier === undefined ? {} : { fixedDossier: itemOptions.fixedDossier }),
  });
  return { ports: crew.ports, steps };
}
