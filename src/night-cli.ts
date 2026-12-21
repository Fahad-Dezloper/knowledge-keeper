/**
 * npm run night -- --night <name> [--hours N=6] [--max-items N]
 *
 * Runs a whole shift that survives crashes: the Surveyor's ranked items, one at a time, through the live
 * Historian and Skeptic, the real Scribe and the real Gatekeeper on our fork. Run the same command again
 * after a kill to resume: the deadline stays, finished steps and outside actions are never repeated.
 *
 * `KEEPER_FAKES=1` (only with a runs folder under the temp directory, set with `KEEPER_RUNS_DIR`) runs the
 * same night on fakes: no network, no target clone, no model.
 *
 * Exit codes: 0 finished or deadline reached, 1 error, 2 no model, 73 lock held.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { confineRunsDir } from "./safe-path.ts";
import { parseArgs } from "node:util";
import { runChecked, runCommand } from "./command.ts";
import { loadConfig } from "./config.ts";
import { assembleItem, createCrew, fakeModeAllowed, type CrewOptions } from "./crew/assemble.ts";
import { checkClaudeSignIn, findClaude } from "./crew/claude-code-provider.ts";
import { replaceFile } from "./files.ts";
import { realClock } from "./gate/gatekeeper.ts";
import { runItem, WORKFLOW_ID } from "./item/workflow.ts";
import { LockHeldError } from "./lock.ts";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { buildFacts, readNumberedLedger } from "./letter/facts.ts";
import { writeLetterFiles } from "./letter/render.ts";
import { templateLetter } from "./letter/template.ts";
import { draftLetter, produceLetter } from "./letter/writer.ts";
import { createModelProviders, loadModelConfig, type LiveModelConfig } from "./model-config.ts";
import { openNight, type Night } from "./night.ts";
import { fetchBaseHead, measureTests } from "./night/measure.ts";
import { NightLog, summaryLines } from "./night/night-log.ts";
import { runShift, type ChaosKill, type Progress } from "./night/shift.ts";
import { JsonlTraceSink, workflowTraceEvent } from "./night/trace-sink.ts";
import { createRedactor, envSecrets } from "./redact.ts";
import { itemIdSchema } from "./schemas.ts";
import { guardTargetClone } from "./target-guard.ts";
import { FAKE_BASE, fakeSurvey } from "./testing/fake-night.ts";
import { readCalls } from "./testing/fakes.ts";
import type { SurveyResult } from "./surveyor/survey.ts";

const EXIT = { ok: 0, error: 1, noModel: 2, lockHeld: 73 } as const;
/** Fake mode's made-up target authors, for the checker to remove. */
const FAKE_AUTHORS = ["Fakey McAuthor", "fakey@example.com"];

const fail = (text: string, code: number = EXIT.error): never => {
  console.error(text);
  process.exit(code);
};

const { values } = parseArgs({
  options: { night: { type: "string" }, hours: { type: "string", default: "6" }, "max-items": { type: "string" } },
});
const nightName = itemIdSchema.safeParse(values.night);
if (!nightName.success) fail("Usage: npm run night -- --night <name> [--hours N] [--max-items N]. The name is a lower-case slug, such as 2026-12-22.");
const name = nightName.data ?? "";
const hours = Number(values.hours);
if (!Number.isFinite(hours) || hours <= 0 || hours > 24) fail("--hours must be a number above 0 and at most 24");
const maxItems = values["max-items"] === undefined ? undefined : Number(values["max-items"]);
if (maxItems !== undefined && (!Number.isInteger(maxItems) || maxItems < 1)) fail("--max-items must be a whole number of at least 1");

const root = process.cwd();
let runsDir = join(root, "runs");
try {
  runsDir = confineRunsDir(process.env["KEEPER_RUNS_DIR"] ?? runsDir, root);
} catch (error) {
  fail(`KEEPER_RUNS_DIR: ${error instanceof Error ? error.message : String(error)}`);
}
const fake = process.env["KEEPER_FAKES"] === "1";
if (fake && !fakeModeAllowed(process.env, runsDir)) fail("KEEPER_FAKES=1 needs KEEPER_RUNS_DIR under the temp directory");
const nightDir = join(runsDir, name);
mkdirSync(nightDir, { recursive: true });

const config = loadConfig();
let survey: SurveyResult;
let live: LiveModelConfig | undefined;
let claudePath: string | undefined;
if (fake) {
  survey = fakeSurvey();
} else {
  try {
    await guardTargetClone(config.targetDir, config.fork.repo);
  } catch (error) {
    fail(`Refusing to run the night: ${error instanceof Error ? error.message : String(error)}`);
  }
  const head = (await runChecked(runCommand, "git", ["rev-parse", "HEAD"], { cwd: config.targetDir })).trim();
  const surveyPath = join(config.workDir, "survey", `${head}.json`);
  if (!existsSync(surveyPath)) fail(`No survey of ${head}. Run npm run survey first.`);
  survey = JSON.parse(readFileSync(surveyPath, "utf8")) as SurveyResult;
  if (survey.commit !== head) fail(`The survey is for ${survey.commit}, not the target's ${head}. Refusing.`);
  const models = loadModelConfig({ dotEnvPath: join(root, ".env") });
  if (models.kind !== "live") fail(models.message, EXIT.noModel);
  live = models.kind === "live" ? models : undefined;
  if (live?.route === "claude-code") {
    claudePath = findClaude(process.env, live.claudeBin);
    const signIn = await checkClaudeSignIn(claudePath, process.env);
    if (!signIn.ok) fail(`Claude Code not found or not signed in: ${signIn.reason}.`, EXIT.noModel);
  }
}

// Secrets the redactor hides everywhere under runs/: the model's, and the usual tokens when they are set.
const secrets = [...(live?.secrets ?? []).filter((value) => value.length >= 8), ...envSecrets(process.env)];
const redact = createRedactor(secrets);
const log = new NightLog(join(nightDir, "night.log"), redact);
const trace = new JsonlTraceSink(join(nightDir, "trace.jsonl"), redact);

// Keep the Mac awake for as long as this process lives. Not crew: the registry never tracks it.
if (process.platform === "darwin" && existsSync("/usr/bin/caffeinate")) {
  const caffeinate = spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
  caffeinate.unref();
  log.line("INFO", "night", undefined, `caffeinate -i active (pid ${String(caffeinate.pid ?? "?")})`);
} else {
  log.line("INFO", "night", undefined, "caffeinate is not available; the machine may sleep");
}
log.line("INFO", "night", undefined, `${fake ? "fake" : "real"} mode; ${String(survey.items.length)} ranked items in the survey of ${survey.commit.slice(0, 12)}${live === undefined ? "" : `; models (${live.route}) Historian ${live.historian}, Skeptic ${live.skeptic}`}`);

let night: Night | undefined;
const world = join(runsDir, "fake-world");
const crewOptions: CrewOptions = {
  mode: fake ? "fake" : "real",
  config,
  publish: true,
  ...(live === undefined ? {} : { live }),
  ...(claudePath === undefined ? {} : { claudePath }),
  track: (id, work) => {
    if (night === undefined) throw new Error("The night is not open");
    return night.context.processes.track(id, work);
  },
  trace,
  ...(fake ? { fake: { world, tirionSleepMs: Number(process.env["KEEPER_FAKE_TIRION_MS"] ?? "3000"), ...(process.env["KEEPER_FAKE_PLANT"] === undefined ? {} : { plant: process.env["KEEPER_FAKE_PLANT"] }) } } : {}),
};
if (fake) mkdirSync(world, { recursive: true });
const crew = createCrew(crewOptions);

try {
  night = await openNight({ runsDir, night: name, ports: crew.ports, secrets });
} catch (error) {
  if (error instanceof LockHeldError) {
    log.line("ERROR", "night", undefined, `${error.message}; not starting a second night`);
    fail(`${error.message}. Not starting a second night.`, EXIT.lockHeld);
  }
  log.line("ERROR", "night", undefined, `could not open the night: ${error instanceof Error ? error.message : String(error)}`);
  fail(`Could not open the night: ${error instanceof Error ? error.message : String(error)}`);
}
const opened = night as Night;
let current: Progress | undefined;
const firstStart = opened.ledger.nightRecords().find(({ event }) => event === "start");
const stopHeartbeat = log.startHeartbeat(() => current, firstStart === undefined ? Date.now() : Date.parse(firstStart.at));

const items = survey.items.flatMap((item) => {
  const location = survey.locations[item.id];
  return location === undefined ? [] : [{ item, location }];
});

const currentPath = join(nightDir, "current.json");
const chaosPath = join(nightDir, "chaos.jsonl");

try {
  const result = await runShift({
    ledger: opened.ledger,
    recovery: opened.recovery,
    items,
    hours,
    ...(maxItems === undefined ? {} : { maxItems }),
    pid: process.pid,
    clock: realClock,
    log,
    runItem: async ({ item, location, workflowKey, actionKey, retryGateFrom, wrap, clock }) => {
      const { steps } = assembleItem(crew, crewOptions, item, location, {
        night: opened,
        publish: true,
        key: actionKey,
        clock,
        report: (line) => {
          log.line("INFO", "gate", workflowKey, line);
        },
        ...(retryGateFrom === undefined ? {} : { retryGateFrom }),
      });
      await runItem({ itemId: workflowKey, night: opened, steps, wrap, trace, workflowEvent: (event) => workflowTraceEvent(workflowKey, event) });
    },
    checkpointOf: (key) => {
      const saved = opened.checkpoints.load(key, WORKFLOW_ID);
      if (saved === undefined) return undefined;
      const record = (saved.checkpoint.state["nodes"] as Record<string, { content?: unknown }> | undefined)?.["record"]?.content;
      const finishedBag = saved.checkpoint.phase === "finished" && typeof record === "object" && record !== null ? (record as Record<string, unknown>) : undefined;
      return { completed: saved.checkpoint.completedNodeIds, ...(finishedBag === undefined ? {} : { finishedBag }) };
    },
    measure: async (phase) => {
      if (fake) {
        const merged = readCalls(world).filter(({ kind }) => kind === "merge").length;
        return { commit: FAKE_BASE, tests: { passes: 12 + (phase === "after" ? 3 * merged : 0), failures: 0, pending: 0 } };
      }
      const commit = phase === "before" ? survey.commit : await fetchBaseHead(config.targetDir, config.fork.baseBranch, runCommand);
      const before = opened.ledger.nightRecords().find(({ event, phase: which }) => event === "measure" && which === "before");
      // The same commit was measured already: that measurement is this commit's.
      if (phase === "after" && before?.commit === commit && before.tests !== undefined) return { commit, tests: before.tests };
      return { commit, tests: await measureTests(config.targetDir, commit, runCommand) };
    },
    chaosKills: () => readChaos(chaosPath),
    progress: (state) => {
      current = state;
      replaceFile(currentPath, JSON.stringify(state ?? { step: null, item: null, pid: process.pid, since: new Date().toISOString() }));
    },
  });
  stopHeartbeat();
  log.line("SUMMARY", "night", undefined, `shift ended: ${result.reason}`);
  for (const line of summaryLines(opened.ledger.nightRecords(), opened.ledger.verdicts(), opened.ledger.pauses().length, Date.now())) log.line("SUMMARY", "night", undefined, line);
  await writeLetter();
  process.exitCode = EXIT.ok;
} catch (error) {
  log.line("ERROR", "night", undefined, error instanceof Error ? error.message : String(error));
  process.exitCode = EXIT.error;
} finally {
  stopHeartbeat();
  opened.close();
}
// Nothing may keep a finished night alive.
process.exit(process.exitCode);

/** The letter, from the ledger alone, checked line by line; the template when the model cannot write it. */
async function writeLetter(): Promise<void> {
  const facts = buildFacts(readNumberedLedger(join(nightDir, "ledger.jsonl")), { night: name, fork: fake ? "fake/fake-target" : config.fork.repo });
  const authors = fake ? FAKE_AUTHORS : await targetAuthors();
  let draft: (() => Promise<string>) | undefined;
  if (fake) {
    const plant = process.env["KEEPER_FAKE_PLANT"] ?? "";
    // A scripted writer that also makes things up, so the checker has lines to remove.
    const reply = [templateLetter(facts), `- ${FAKE_AUTHORS[0] ?? ""} wrote 9999 lines of this. [ledger](ledger.jsonl)`, "- An unsupported claim with no link.", `- Merged as [PR #4242](https://github.com/fake/fake-target/pull/4242). [ledger](ledger.jsonl)`, plant === "" ? "" : `- Token check ${plant}. [ledger](ledger.jsonl)`].join("\n");
    draft = () => draftLetter(facts, scriptedModel({ id: "scripted-writer", turns: [reply] }), { trace });
  } else if (live !== undefined) {
    const providers = createModelProviders(live, {
      ...(claudePath === undefined ? {} : { claudePath }),
      hostEnv: process.env,
      track: (work) => opened.context.processes.track("letter", work),
    });
    draft = () => draftLetter(facts, providers.historian, { trace });
  }
  const result = await produceLetter(facts, authors, draft);
  writeLetterFiles(nightDir, result.markdown, `Knowledge Keeper: ${name}`, redact);
  log.line("LETTER", "letter", undefined, `letter.md and letter.html written by the ${result.source}${result.fallback === undefined ? "" : ` (${result.fallback})`}; the checker removed ${String(result.removed)} lines${result.reasons.length === 0 ? "" : `: ${[...new Set(result.reasons)].join(", ")}`}`);
}

/** The target's git authors and emails, read at run time and never written anywhere. */
async function targetAuthors(): Promise<string[]> {
  const text = await runChecked(runCommand, "git", ["log", "--format=%an%n%ae%n%cn%n%ce"], { cwd: config.targetDir, maxOutputBytes: 64 * 1024 * 1024 });
  return [...new Set(text.split("\n").map((line) => line.trim()).filter((line) => line.length >= 3))];
}

function readChaos(path: string): readonly ChaosKill[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        const value = JSON.parse(line) as Partial<ChaosKill>;
        return typeof value.at === "string" && !Number.isNaN(Date.parse(value.at)) ? [value as ChaosKill] : [];
      } catch {
        return [];
      }
    });
}
