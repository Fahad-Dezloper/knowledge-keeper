/**
 * npm run item -- <item id> [--dossier <file>] [--publish]
 *
 * Runs one surveyed item from start to finish: Historian -> Skeptic -> quote checker -> Scribe -> checks.
 * Without --publish it never pushes, opens a pull request or merges. With --publish the Gatekeeper takes
 * over: it pushes keeper/<item> to our fork only, opens the pull request there, waits for CI and the
 * SonarQube gate on the exact head commit, sends failures back to the Scribe at most twice, and merges or
 * parks. Run the same command again to resume: finished steps and outside actions are never repeated.
 *
 * `--dossier` takes a hand-written VerifiedDossier in place of the Historian and the Skeptic. Its quotes
 * still go through the quote checker.
 *
 * Prints ids, paths, counts and checks only: never source text, never a key, never a person's name.
 * Exit codes: 0 finished, 1 error, 2 no model (Claude Code not found or not signed in, or no key on the API
 * route), 3 Tirion's result unknown, 75 paused for a usage limit.
 */
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { runChecks } from "./checks/run-checks.ts";
import { runChecked, runCommand } from "./command.ts";
import { loadConfig } from "./config.ts";
import { checkClaudeSignIn, findClaude } from "./crew/claude-code-provider.ts";
import { investigate } from "./crew/investigate.ts";
import type { InvestigationInput } from "./crew/packet.ts";
import { collectEvidence, type Evidence } from "./evidence/collect.ts";
import type { Source } from "./evidence/sources.ts";
import { createCiPort, createGitHubPort, createGitPort } from "./gate/github-ports.ts";
import { createSonarGate } from "./gate/sonar-gate.ts";
import { GhReader } from "./gh.ts";
import { GitHubWriter } from "./gh-writer.ts";
import { guardTargetClone } from "./target-guard.ts";
import { createItemSteps, runItem, STEP_NAMES, type StepName } from "./item/workflow.ts";
import { createModelProviders, loadModelConfig } from "./model-config.ts";
import { openNight } from "./night.ts";
import type { Ports } from "./ports.ts";
import { UnknownResultError } from "./reconcile.ts";
import { verifiedDossierSchema, type VerifiedDossier, type WorkItem } from "./schemas.ts";
import { createRealTirion } from "./scribe/real-tirion.ts";
import { UsageLimitPause } from "./scribe/report.ts";
import { ensureWorktree } from "./scribe/worktree.ts";
import type { SurveyResult } from "./surveyor/survey.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { dossier: { type: "string" }, night: { type: "string", default: "items" }, round: { type: "string", default: "1" }, publish: { type: "boolean", default: false } },
});
const publish = values.publish;
const round = Number(values.round);
if (!Number.isInteger(round) || round < 1 || round > 99) {
  console.error("--round must be a whole number from 1 to 99");
  process.exit(1);
}
if (publish && round !== 1) {
  console.error("--publish starts at round 1: the Gatekeeper runs the repair rounds itself");
  process.exit(1);
}
const itemId = positionals[0];
if (itemId === undefined) {
  console.error("Usage: npm run item -- <item id> [--dossier <verified-dossier.json>] [--night <name>] [--round <n>]");
  process.exit(1);
}

const config = loadConfig();
const root = process.cwd();
if (publish) {
  // Before anything runs: the target clone must point at our fork and nothing else.
  try {
    await guardTargetClone(config.targetDir, config.fork.repo);
  } catch (error) {
    console.error(`Refusing to publish: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
const commit = (await runChecked(runCommand, "git", ["rev-parse", "HEAD"], { cwd: config.targetDir })).trim();
const survey = JSON.parse(readFileSync(join(config.workDir, "survey", `${commit}.json`), "utf8")) as SurveyResult;
const surveyed = survey.items.find(({ id }) => id === itemId);
const where = survey.locations[itemId];
if (surveyed === undefined || where === undefined) {
  console.error(`No item ${itemId} in the survey of ${commit}. Run npm run survey first.`);
  process.exit(1);
}
const item: WorkItem = surveyed;
const location: { readonly startLine: number; readonly endLine: number } = where;

let fixedDossier: VerifiedDossier | undefined;
if (values.dossier !== undefined) {
  fixedDossier = verifiedDossierSchema.parse(JSON.parse(readFileSync(resolve(values.dossier), "utf8")));
  if (fixedDossier.itemId !== itemId) throw new Error(`The dossier is for ${fixedDossier.itemId}, not ${itemId}`);
}

// Before anything is written: without a model, stop here, before the Historian.
const STOP = "Stopping before the Historian. Nothing was written. (Use --dossier to run the Scribe on a hand-written dossier.)";
const models = loadModelConfig({ dotEnvPath: join(root, ".env") });
let claudePath: string | undefined;
if (fixedDossier === undefined) {
  if (models.kind !== "live") {
    console.log(`${models.message}\n${STOP}`);
    process.exit(2);
  }
  if (models.route === "claude-code") {
    claudePath = findClaude(process.env, models.claudeBin);
    const signIn = await checkClaudeSignIn(claudePath, process.env);
    if (!signIn.ok) {
      console.log(`Claude Code not found or not signed in: ${signIn.reason}.\nThe Historian and the Skeptic use the operator's own Claude Code sign-in by default; set KEEPER_MODEL_PROVIDER=api to use an API key instead.\n${STOP}`);
      process.exit(2);
    }
  }
}
const live = fixedDossier === undefined && models.kind === "live" ? models : undefined;

const gh = new GhReader();
let evidence: Evidence | undefined;
async function gatherEvidence(): Promise<Evidence> {
  evidence ??= await collectEvidence(
    { file: item.file, startLine: location.startLine, endLine: location.endLine, commit: item.baseCommit },
    { repo: config.targetDir, cacheDir: join(config.workDir, "cache"), upstreamRepo: config.upstreamRepo, gh },
  );
  return evidence;
}
const sources = async (): Promise<readonly Source[]> => {
  const { commits, threads } = await gatherEvidence();
  return [...commits, ...threads];
};

// Round 1 uses the item's fixed branch. A later round of a single-item run gets its own worktree and branch,
// so it never continues or overwrites an earlier round's work.
const suffix = round === 1 ? "" : `-round-${String(round)}`;
const worktreeFor = (id: string): string => join(config.workDir, "worktrees", `${id}${suffix}`);
const nodeBin = dirname(process.execPath);
const PATH = [nodeBin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
const HOME = process.env["HOME"] ?? "";
const USER = process.env["USER"] ?? "";

const refuse = (what: string) => (): never => {
  throw new Error(`npm run item never ${what}`);
};
const writer = new GitHubWriter({ fork: config.fork.repo, baseBranch: config.fork.baseBranch, targetDir: config.targetDir });
const outside: Pick<Ports, "git" | "github" | "sonar" | "ci"> = publish
  ? { git: createGitPort(writer), github: createGitHubPort(writer), ci: createCiPort(writer), sonar: createSonarGate({ hostUrl: config.sonar.hostUrl, projectKey: config.sonar.projectKey }) }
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
    investigate: async () => {
      if (live === undefined) throw new Error("No model is configured");
      const text = await runChecked(runCommand, "git", ["show", `${item.baseCommit}:${item.file}`], { cwd: config.targetDir });
      const input: InvestigationInput = {
        item,
        code: { startLine: where.startLine, endLine: where.endLine, text: text.split("\n").slice(where.startLine - 1, where.endLine).join("\n") },
        sources: await sources(),
      };
      const providers = createModelProviders(live, {
        ...(claudePath === undefined ? {} : { claudePath }),
        hostEnv: process.env,
        // Each `claude` child runs under the process registry, like Tirion.
        track: (work) => night.context.processes.track(itemId, work),
      });
      const result = await investigate(input, providers);
      return { ...result, handoffChain: [...result.handoffChain] };
    },
  },
};

const night = await openNight({ runsDir: join(root, "runs"), night: values.night, ports, secrets: live?.secrets ?? [] });
const started: StepName[] = [];
try {
  if (night.recovery.stopped.some(({ stopped }) => stopped.length > 0)) console.log(`Stopped leftover processes from an earlier run: ${String(night.recovery.stopped.flatMap(({ stopped }) => stopped).length)}`);
  console.log(`${itemId}: ${item.functionName} in ${item.file}:${String(where.startLine)}-${String(where.endLine)} at ${item.baseCommit.slice(0, 12)}`);
  console.log(fixedDossier === undefined ? `models (${live?.route ?? "?"}): Historian ${live?.historian ?? "?"}, Skeptic ${live?.skeptic ?? "?"}` : "dossier: hand-written, Historian and Skeptic not used");
  const steps = createItemSteps({
    itemId,
    night,
    sonar: ports.sonar,
    ci: ports.ci,
    gate: { timing: config.gate, report: (line) => {
        console.log(`\n  ${new Date().toISOString().slice(11, 19)} gate: ${line}`);
      } },
    loadItem: () => item,
    sources: (selected) => (selected.id === itemId ? sources() : Promise.reject(new Error("unexpected item"))),
    models:
      live === undefined
        ? { historian: "hand-written", skeptic: "hand-written" }
        : live.route === "claude-code"
          ? { historian: `claude-code:${live.historian}`, skeptic: `claude-code:${live.skeptic}` }
          : { historian: live.historian, skeptic: live.skeptic },
    prepareWorktree: (selected) =>
      ensureWorktree({ repo: config.targetDir, dir: worktreeFor(selected.id), itemId: selected.id, baseCommit: selected.baseCommit, branch: `keeper/${selected.id}${suffix}` }),
    round,
    checks: (changes, worktree) => runChecks(changes, worktree, { run: runCommand, env: { PATH, HOME }, scratchRoot: tmpdir() }),
    publish,
    ...(fixedDossier === undefined ? {} : { fixedDossier }),
  });
  const outcome = await runItem({
    itemId,
    night,
    steps,
    wrap: async (name, run) => {
      if (started.length === 0) {
        const skipped = STEP_NAMES.slice(0, STEP_NAMES.indexOf(name));
        if (skipped.length > 0) console.log(`resumed: skipped finished steps ${skipped.join(", ")}`);
      }
      started.push(name);
      const at = Date.now();
      process.stdout.write(`step ${name} ... `);
      const result = await run();
      console.log(`done (${String(Math.round((Date.now() - at) / 1000))} s)`);
      return result;
    },
  });
  if (outcome.state === "already-finished") console.log("This item already finished; nothing ran again.");
  const write = night.ledger.action(`${itemId}/write/${String(round)}`);
  const found = night.ledger.action(`${itemId}/investigate`)?.result as
    | { dossier?: { behaviours?: { reasons?: unknown[] }[]; questions?: unknown[] }; verdicts?: { verdicts?: { keep?: boolean }[] }; handoffChain?: string[]; models?: { historian?: string; skeptic?: string } }
    | undefined;
  if (found !== undefined) {
    const reasons = (found.dossier?.behaviours ?? []).reduce((sum, { reasons: list = [] }) => sum + list.length, 0);
    const rejected = (found.verdicts?.verdicts ?? []).filter(({ keep }) => keep === false).length;
    console.log(`investigation: ${String(found.dossier?.behaviours?.length ?? 0)} behaviours, ${String(reasons)} reasons, ${String(rejected)} rejected by the Skeptic; handoff ${(found.handoffChain ?? []).join(" > ")}; models ${found.models?.historian ?? "?"} / ${found.models?.skeptic ?? "?"}`);
  }
  const changes = write?.result as { sessionId?: string; tirionSessionId?: string; changedFiles?: string[]; model?: string; headCommit?: string } | undefined;
  if (changes !== undefined) {
    console.log(`sessions: ours ${changes.sessionId ?? "?"}, Tirion ${changes.tirionSessionId ?? "?"}; model ${changes.model ?? "?"}`);
    console.log(`changed files at ${changes.headCommit?.slice(0, 12) ?? "?"}: ${(changes.changedFiles ?? []).join(", ")}`);
  }
  const verdict = night.ledger.verdictFor(itemId);
  console.log(`verdict: ${verdict?.outcome ?? "none"}${verdict !== undefined && "reason" in verdict ? ` (${verdict.reason})` : ""}`);
  if (verdict !== undefined && "pullRequest" in verdict && verdict.pullRequest !== undefined) {
    console.log(`pull request: https://github.com/${config.fork.repo}/pull/${String(verdict.pullRequest)} at ${verdict.headCommit ?? "?"}${"rounds" in verdict && verdict.rounds !== undefined ? `, ${String(verdict.rounds)} Scribe rounds` : ""}`);
  }
  const merge = night.ledger.action(`${itemId}/merge`);
  if (merge?.result !== undefined) console.log(`merged: ${JSON.stringify(merge.result)}`);
  if (publish) console.log(`GitHub writes this run, all through the allow-list: ${writer.started.filter((call) => !call.startsWith("gh GET") && call !== "git ls-remote").join(", ") || "none"}`);
  console.log(`worktree: ${worktreeFor(itemId)}`);
  console.log(`gh calls this run: ${String(gh.calls)}, all GET`);
} catch (error) {
  if (started.length > 0) console.log("stopped");
  if (error instanceof UsageLimitPause) {
    night.ledger.pause(itemId, error.message, error.resumeAt);
    console.log(`Paused, not failed: ${error.message}. Run the same command again${error.resumeAt === undefined ? " later" : ` after ${error.resumeAt}`} to continue the same session.`);
    process.exitCode = 75;
  } else if (error instanceof UnknownResultError) {
    console.log(`Unknown, not failed: ${error.message}. Run the same command again to continue the same Tirion session.`);
    process.exitCode = 3;
  } else {
    console.error(`Failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
} finally {
  night.close();
}
