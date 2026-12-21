/**
 * Spike 3: does an Omega workflow resume after SIGKILL without repeating finished steps?
 *
 * The parent starts a child that runs a 4-step workflow whose step 3 never returns, kills it with
 * SIGKILL, then starts a second child that resumes from the checkpoint on disk.
 *
 *   node spikes/03-crash-safe-workflow.ts
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentWorkflowRunner,
  defineWorkflow,
  inputStep,
  OmegaRuntime,
  outputStep,
  tool,
  ToolRegistry,
  toolStep,
  type AgentWorkflowStreamEvent,
} from "@future-agi/omega-core";
import { CheckpointStore, type SavedCheckpoint } from "../src/checkpoint-store.ts";
import { createRedactor } from "../src/redact.ts";
import { countEffects, readEffects, recordEffect, type Effect } from "../src/testing/effects.ts";

const STEPS = ["step_1", "step_2", "step_3", "step_4"] as const;
const SELF = fileURLToPath(import.meta.url);

const workflow = defineWorkflow({
  id: "spike-crash-safe",
  name: "Spike: crash-safe workflow",
  steps: [
    inputStep(),
    ...STEPS.map((name) => toolStep(name, name, { arguments: { item: "{{input.item}}" } })),
    outputStep("final", { inputFrom: "nodes.step_4.content" }),
  ],
}).workflow;

const ITEM = "spike-3";
const store = (dir: string): CheckpointStore => new CheckpointStore(dir, createRedactor([]));

function loadSaved(dir: string): SavedCheckpoint {
  const saved = store(dir).load(ITEM, workflow.id);
  if (saved === undefined) throw new Error("No checkpoint was saved");
  return saved;
}

function createRunner(dir: string, hangAt?: string): AgentWorkflowRunner {
  const tools = new ToolRegistry();
  for (const name of STEPS) {
    tools.register(
      tool({
        name,
        description: `Spike ${name}`,
        inputSchema: { item: "string" },
        execute: async () => {
          recordEffect(dir, name, "started");
          if (name === hangAt) {
            await new Promise(() => setInterval(() => undefined, 1_000));
          }
          recordEffect(dir, name, "finished");
          return { doneBy: name };
        },
      }),
    );
  }
  // The runner awaits onEvent, so each checkpoint is on disk before the next step starts.
  const onEvent = (event: AgentWorkflowStreamEvent): void => {
    if (event.kind !== "workflow.checkpointed" || event.checkpoint === undefined) return;
    store(dir).save(ITEM, { workflowId: workflow.id, workflowRunId: event.workflowRunId, checkpoint: event.checkpoint });
  };
  return new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), onEvent });
}

async function runChild(mode: string, dir: string): Promise<void> {
  if (mode === "--start") {
    await createRunner(dir, "step_3").run(workflow, { input: { item: "demo" } });
    return;
  }
  const { checkpoint } = loadSaved(dir);
  const result = await createRunner(dir).resume(workflow, { input: checkpoint.state.input ?? null }, { checkpoint });
  if (result.status !== "succeeded") throw new Error(`Resume ended ${result.status}`);
}

interface ChildExit {
  readonly pid: number | undefined;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

function startChild(mode: string, dir: string) {
  const child = spawn(process.execPath, [SELF, mode, dir], { stdio: ["ignore", "inherit", "inherit"] });
  const exited = new Promise<ChildExit>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      resolve({ pid: child.pid, code, signal });
    });
  });
  return { child, exited };
}

export interface CrashReport {
  readonly killed: ChildExit;
  readonly resumed: ChildExit;
  readonly effects: readonly Effect[];
  readonly checkpointAtKill: { readonly superstep: number; readonly next: readonly string[] };
}

export async function crashAndResume(dir: string): Promise<CrashReport> {
  const first = startChild("--start", dir);
  const deadline = Date.now() + 30_000;
  while (countEffects(readEffects(dir), "step_3", "started") === 0) {
    if (first.child.exitCode !== null || Date.now() > deadline) {
      first.child.kill("SIGKILL");
      throw new Error("The workflow never reached step 3");
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  first.child.kill("SIGKILL");
  const killed = await first.exited;
  const { checkpoint } = loadSaved(dir);
  const resumed = await startChild("--resume", dir).exited;
  return {
    killed,
    resumed,
    effects: readEffects(dir),
    checkpointAtKill: { superstep: checkpoint.superstep, next: checkpoint.nextNodeIds },
  };
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "kk-spike3-"));
  try {
    const report = await crashAndResume(dir);
    console.log(`first process:  pid ${report.killed.pid ?? "?"}, signal ${report.killed.signal ?? "none"}`);
    console.log(`checkpoint:     superstep ${report.checkpointAtKill.superstep}, next ${report.checkpointAtKill.next.join(", ")}`);
    console.log(`second process: pid ${report.resumed.pid ?? "?"}, exit ${report.resumed.code ?? "none"}`);
    for (const effect of report.effects) console.log(`  ${effect.at} pid ${effect.pid} ${effect.step} ${effect.event}`);
    const starts = STEPS.map((step) => countEffects(report.effects, step, "started"));
    console.log(`starts per step: ${starts.join(", ")} (expected 1, 1, 2, 1)`);
    const passed = report.killed.signal === "SIGKILL" && report.resumed.code === 0 && starts.join() === "1,1,2,1";
    console.log(passed ? "PASS" : "FAIL");
    if (!passed) process.exitCode = 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === SELF) {
  const [mode, dir] = process.argv.slice(2);
  if (mode !== undefined && dir !== undefined) await runChild(mode, dir);
  else await main();
}
