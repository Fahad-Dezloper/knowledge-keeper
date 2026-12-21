/**
 * npm run item -- <item id> [--dossier <file>] [--publish]
 *
 * Runs one surveyed item from start to finish: Historian -> Skeptic -> quote checker -> Scribe -> checks.
 * Without --publish it never pushes, opens a pull request or merges. With --publish the Gatekeeper takes
 * over: it pushes keeper/<item> to our fork only, opens the pull request there, waits for CI and the
 * SonarQube gate on the exact head commit, sends failures back to the Scribe at most twice, and merges or
 * parks. Run the same command again to resume: finished steps and outside actions are never repeated.
 *
 * `--publish --retry-gate` retries only the gate and the merge of an item that parked with an open pull
 * request, once, as the night does: for example after the operator fixed CI or brought the branch up to date.
 *
 * `--dossier` takes a hand-written VerifiedDossier in place of the Historian and the Skeptic. Its quotes
 * still go through the quote checker.
 *
 * Prints ids, paths, counts and checks only: never source text, never a key, never a person's name.
 * Exit codes: 0 finished, 1 error, 2 no model (Claude Code not found or not signed in, or no key on the API
 * route), 3 Tirion's result unknown, 75 paused for a usage limit.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runChecked, runCommand } from "./command.ts";
import { loadConfig } from "./config.ts";
import { assembleItem, createCrew, type CrewOptions } from "./crew/assemble.ts";
import { checkClaudeSignIn, findClaude } from "./crew/claude-code-provider.ts";
import { guardTargetClone } from "./target-guard.ts";
import { finishedBag, runItem, STEP_NAMES, type StepName } from "./item/workflow.ts";
import { loadModelConfig } from "./model-config.ts";
import { openNight } from "./night.ts";
import { UnknownResultError } from "./reconcile.ts";
import { verifiedDossierSchema, type VerifiedDossier, type WorkItem } from "./schemas.ts";
import { confineDossier } from "./safe-path.ts";
import { UsageLimitPause } from "./scribe/report.ts";
import type { SurveyResult } from "./surveyor/survey.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    dossier: { type: "string" },
    night: { type: "string", default: "items" },
    round: { type: "string", default: "1" },
    publish: { type: "boolean", default: false },
    "retry-gate": { type: "boolean", default: false },
  },
});
const publish = values.publish;
const retryGate = values["retry-gate"];
if (retryGate && !publish) {
  console.error("--retry-gate needs --publish: it judges and may merge the item's open pull request");
  process.exit(1);
}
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
  // A hand-written dossier lives in fixtures/ or .work/, and is JSON. Nothing else is read.
  let dossierPath: string;
  try {
    dossierPath = confineDossier(values.dossier, root, config.workDir);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  fixedDossier = verifiedDossierSchema.parse(JSON.parse(readFileSync(dossierPath, "utf8")));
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

// Round 1 uses the item's fixed branch. A later round of a single-item run gets its own worktree and branch,
// so it never continues or overwrites an earlier round's work.
const suffix = round === 1 ? "" : `-round-${String(round)}`;
const crewOptions: CrewOptions = {
  mode: "real",
  config,
  publish,
  ...(live === undefined ? {} : { live }),
  ...(claudePath === undefined ? {} : { claudePath }),
  track: (id, work) => night.context.processes.track(id, work),
  worktreeSuffix: suffix,
};
const crew = createCrew(crewOptions);
const gh = crew.gh;
const writer = crew.writer;
const ports = crew.ports;
const worktreeFor = crew.worktreeFor;

const night = await openNight({ runsDir: join(root, "runs"), night: values.night, ports, secrets: live?.secrets ?? [] });
const started: StepName[] = [];
// A gate-only retry, as the night does it once for a parked item with an open pull request: the finished
// run's last bag, under its own workflow key, so it too runs once and resumes after a kill.
let retryGateFrom: Readonly<Record<string, unknown>> | undefined;
if (retryGate) {
  const parked = night.ledger.verdictFor(itemId);
  retryGateFrom = finishedBag(night.checkpoints, itemId);
  if (parked?.outcome !== "parked" || !("pullRequest" in parked) || parked.pullRequest === undefined || retryGateFrom === undefined) {
    console.error(`--retry-gate needs a finished run of ${itemId} in night ${values.night} that parked with a pull request`);
    night.close();
    process.exit(1);
  }
}
const workflowKey = retryGate ? `${itemId}#retry` : itemId;
try {
  if (night.recovery.stopped.some(({ stopped }) => stopped.length > 0)) console.log(`Stopped leftover processes from an earlier run: ${String(night.recovery.stopped.flatMap(({ stopped }) => stopped).length)}`);
  console.log(`${itemId}: ${item.functionName} in ${item.file}:${String(where.startLine)}-${String(where.endLine)} at ${item.baseCommit.slice(0, 12)}`);
  console.log(fixedDossier === undefined ? `models (${live?.route ?? "?"}): Historian ${live?.historian ?? "?"}, Skeptic ${live?.skeptic ?? "?"}` : "dossier: hand-written, Historian and Skeptic not used");
  const { steps } = assembleItem(crew, crewOptions, item, location, {
    night,
    publish,
    round,
    report: (line) => {
      console.log(`\n  ${new Date().toISOString().slice(11, 19)} gate: ${line}`);
    },
    ...(fixedDossier === undefined ? {} : { fixedDossier }),
    ...(retryGateFrom === undefined ? {} : { retryGateFrom }),
  });
  const outcome = await runItem({
    itemId: workflowKey,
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
  if (publish && writer !== undefined) console.log(`GitHub writes this run, all through the allow-list: ${writer.started.filter((call) => !call.startsWith("gh GET") && call !== "git ls-remote").join(", ") || "none"}`);
  console.log(`worktree: ${worktreeFor(itemId)}`);
  console.log(`gh calls this run: ${String(gh?.calls ?? 0)}, all GET`);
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
