/**
 * Fakes for the outside world. Their state is a file of calls, so it survives a kill, and every change
 * to the world can be counted. They do what they are told twice if asked twice: avoiding that is the
 * crew's job.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PullRequest } from "../actions.ts";
import { investigate } from "../crew/investigate.ts";
import type { InvestigationInput } from "../crew/packet.ts";
import type { CiState, Ports, SonarReading } from "../ports.ts";
import type { Dossier, SkepticVerdicts } from "../schemas.ts";
import { recordEffect } from "./effects.ts";
import { appendJsonLine, readJsonLines } from "./jsonl.ts";
import { scriptedCrew } from "./scripted-crew.ts";

export type Call =
  | { readonly kind: "push"; readonly branch: string; readonly commit: string }
  | { readonly kind: "delete-branch"; readonly branch: string }
  | { readonly kind: "open-pr"; readonly branch: string; readonly headCommit: string }
  | { readonly kind: "close-pr"; readonly number: number }
  | { readonly kind: "merge"; readonly number: number };

const FAKE_TIRION = fileURLToPath(new URL("./fake-tirion.ts", import.meta.url));
const callsPath = (world: string): string => join(world, "calls.jsonl");

/** A stand-in 40-character commit id: the first 40 hex digits of the text's SHA-256. */
export const sha = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 40);
export const readCalls = (world: string): Call[] => readJsonLines(callsPath(world)) as Call[];
export const addCall = (world: string, call: Call): void => {
  appendJsonLine(callsPath(world), call);
};

function pullRequests(world: string): PullRequest[] {
  const pulls: PullRequest[] = [];
  for (const call of readCalls(world)) {
    if (call.kind === "open-pr") {
      pulls.push({ number: pulls.length + 1, branch: call.branch, headCommit: call.headCommit, state: "open" });
    } else if (call.kind === "push") {
      // As on GitHub: an open pull request follows its branch.
      for (const [index, pull] of pulls.entries()) if (pull.state === "open" && pull.branch === call.branch) pulls[index] = { ...pull, headCommit: call.commit };
    } else if (call.kind === "close-pr" || call.kind === "merge") {
      const pull = pulls[call.number - 1];
      if (pull === undefined) throw new Error(`No pull request ${call.number}`);
      pulls[call.number - 1] =
        call.kind === "merge" ? { ...pull, state: "merged", mergeCommit: sha(`merge ${pull.headCommit}`) } : { ...pull, state: "closed" };
    }
  }
  return pulls;
}

export interface FakeOptions {
  /** Called right before and right after each change to the world. A kill test stops here. */
  readonly pause?: (point: string) => Promise<void>;
  /** Makes Tirion hang after its first file in this round, so it is certainly still running when the crew is killed. */
  readonly holdTirionRound?: number;
  /** What the scripted Historian and Skeptic answer. Each model run is recorded as a `model` effect. */
  readonly investigation?: { readonly input: InvestigationInput; readonly dossier: Dossier; readonly verdicts: SkepticVerdicts };
  /** CI for a commit. Green by default. */
  readonly ci?: (headCommit: string) => CiState;
  /** SonarQube for a pull request's head. OK for that head by default. */
  readonly sonar?: (pullRequest: number, headCommit: string) => SonarReading;
  /** The files a pull request changes. By default, the files in the item's fake worktree under test/. */
  readonly pullFiles?: readonly string[];
  /** More arguments for the fake Tirion, such as `--sleep=3000` or `--why`. */
  readonly tirionFlags?: readonly string[];
}

export function createFakePorts(world: string, { pause = () => Promise.resolve(), holdTirionRound, investigation, ci, sonar, pullFiles, tirionFlags = [] }: FakeOptions = {}): Ports {
  const change = async (name: string, call: Call): Promise<void> => {
    await pause(`${name}:before`);
    addCall(world, call);
    await pause(`${name}:after`);
  };
  const pull = (number: number): PullRequest => {
    const found = pullRequests(world)[number - 1];
    if (found === undefined) throw new Error(`No pull request ${number}`);
    return found;
  };
  return {
    git: {
      remoteHead: (branch) => {
        let head: string | undefined;
        for (const call of readCalls(world)) {
          if (call.kind === "push" && call.branch === branch) head = call.commit;
          if (call.kind === "delete-branch" && call.branch === branch) head = undefined;
        }
        return Promise.resolve(head);
      },
      // A push to a branch that already has one is a repair round's push.
      push: ({ branch, commit }) => change(readCalls(world).some((call) => call.kind === "push" && call.branch === branch) ? "repair:push" : "push", { kind: "push", branch, commit }),
    },
    github: {
      pullRequests: (branch) => Promise.resolve(pullRequests(world).filter((candidate) => candidate.branch === branch)),
      openPullRequest: async ({ branch, headCommit }) => {
        await change("open-pr", { kind: "open-pr", branch, headCommit });
        return pull(pullRequests(world).length);
      },
      merge: async ({ number, headCommit }) => {
        if (pull(number).headCommit !== headCommit) throw new Error("The head commit has changed");
        await change("merge", { kind: "merge", number });
        return { mergeCommit: pull(number).mergeCommit ?? "" };
      },
      pullFiles: async (number) => {
        await pause("gate:files");
        if (pullFiles !== undefined) return pullFiles;
        const tests = join(world, "worktrees", pull(number).branch.replace(/^keeper\//, ""), "test");
        return existsSync(tests) ? readdirSync(tests).sort().map((name) => `test/${name}`) : [];
      },
    },
    sonar: {
      gate: async ({ pullRequest, headCommit }) => {
        await pause("sonar:poll");
        return sonar?.(pullRequest, headCommit) ?? { gate: { status: "OK", commit: headCommit }, analysedCommit: headCommit, failures: [] };
      },
    },
    ci: {
      checks: async (headCommit) => {
        await pause("ci:poll");
        return ci?.(headCommit) ?? { state: "success", runs: ["fake-ci"] };
      },
    },
    investigator: {
      investigate: async () => {
        if (investigation === undefined) throw new Error("No investigation was scripted");
        await pause("investigate:before");
        recordEffect(world, "model", "started");
        // A real Omega handoff on scripted models. The Skeptic's turn is where a kill lands mid-call.
        const crew = scriptedCrew(investigation.dossier, [
          async () => {
            await pause("investigate:middle");
            return JSON.stringify(investigation.verdicts);
          },
        ]);
        const result = await investigate(investigation.input, crew);
        recordEffect(world, "model", "finished");
        await pause("investigate:after");
        return { ...result, handoffChain: [...result.handoffChain] };
      },
    },
    tirion: {
      run: async ({ itemId, round, sessionId }, env) => {
        const at = round === 1 ? "tirion" : "repair:tirion";
        const holdTirion = holdTirionRound === round;
        await pause(`${at}:before`);
        const args = [FAKE_TIRION, world, itemId, String(round), sessionId, ...(holdTirion ? ["--hold"] : []), ...tirionFlags];
        const child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", "ignore", "inherit"], env: { ...env } });
        const exited = new Promise((resolve) => child.once("exit", resolve));
        if (holdTirion) {
          const first = round === 1 ? "part-1.js" : `repair-${String(round)}.js`;
          while (!existsSync(join(world, "worktrees", itemId, "test", first))) await new Promise((resolve) => setTimeout(resolve, 10));
          await pause(`${at}:middle`);
        }
        await exited;
        await pause(`${at}:after`);
      },
      inspect: ({ itemId, round, sessionId, baseCommit }) => {
        const worktree = join(world, "worktrees", itemId);
        const tests = join(worktree, "test");
        const changedFiles = existsSync(tests) ? readdirSync(tests).sort().map((name) => `test/${name}`) : [];
        const resultPath = join(worktree, `result-${round}.json`);
        const common = { itemId, sessionId, baseCommit, changedFiles };
        if (!existsSync(resultPath)) return Promise.resolve({ ...common, result: "unknown" });
        const { tirionSessionId } = JSON.parse(readFileSync(resultPath, "utf8")) as { tirionSessionId: string };
        return Promise.resolve({ ...common, result: "complete", tirionSessionId, headCommit: sha(changedFiles.join()), model: "fake-model" });
      },
    },
  };
}
