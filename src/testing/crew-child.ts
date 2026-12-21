/**
 * One small crew for the kill test: the nine steps of the spec as a real Omega workflow, on fakes.
 * At `killPoint` it writes `<world>/reached` and hangs, so the test can kill it exactly there.
 * The same command starts and resumes.
 *
 *   node crew-child.ts <runsDir> <world> [killPoint]
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  defineWorkflow,
  inputStep,
  OmegaRuntime,
  outputStep,
  tool,
  ToolRegistry,
  toolStep,
  type JsonObject,
} from "@future-agi/omega-core";
import { z } from "zod";
import { branchFor, pullRequestSchema, type ActionDetail, type ActionName, type ActionResult } from "../actions.ts";
import { writeFlushed } from "../files.ts";
import { openNight } from "../night.ts";
import { runAction } from "../reconcile.ts";
import { completeChangeSetSchema, dossierSchema, gateSchema, verdictSchema, verifiedDossierSchema, workItemSchema } from "../schemas.ts";
import { recordEffect } from "./effects.ts";
import { createFakePorts, sha } from "./fakes.ts";
import { appendJsonLine } from "./jsonl.ts";

const ITEM = "core-append";
const SECRET = "planted-secret-7f3a";

const [runsDir, world, killPoint] = process.argv.slice(2);
if (runsDir === undefined || world === undefined) throw new Error("Usage: crew-child <runsDir> <world> [killPoint]");

const reached = join(world, "reached");
const killable = !existsSync(reached);
const pause = async (point: string): Promise<void> => {
  if (!killable || point !== killPoint) return;
  writeFlushed(reached, point, "w");
  await new Promise(() => setInterval(() => undefined, 1_000));
};

const ports = createFakePorts(world, { pause, holdTirion: killable && killPoint === "tirion:middle" });
const night = await openNight({ runsDir, night: "test-night", ports, secrets: [SECRET] });
appendJsonLine(join(world, "recovery.jsonl"), night.recovery);

async function act<N extends ActionName>(action: N, detail: ActionDetail<N>): Promise<ActionResult<N>> {
  const outcome = await runAction(night.ledger, night.context, ITEM, action, detail);
  if (outcome.state === "parked") throw new Error(`Parked: ${outcome.reason}`);
  return outcome.result;
}

/** What earlier steps found. It travels through Omega's checkpoints, so each step checks what it uses. */
type Bag = Readonly<Record<string, unknown>>;
const reason = { kind: "issue", id: "7", quote: "append must throw once finalized" } as const;
const behaviour = { id: "throws", statement: `Throws when closed (${SECRET})`, looksWrong: false, reasons: [reason] };

const steps: Readonly<Record<string, (bag: Bag) => Promise<Bag> | Bag>> = {
  select: () => ({
    item: workItemSchema.parse({ id: ITEM, file: "lib/core.js", functionName: "append", baseCommit: sha("base"), score: 1, signals: {} }),
  }),
  investigate: ({ item }) => ({ dossier: dossierSchema.parse({ itemId: workItemSchema.parse(item).id, behaviours: [behaviour], questions: [] }) }),
  verify: ({ dossier }) => ({ verified: verifiedDossierSchema.parse({ ...dossierSchema.parse(dossier), rejected: [] }) }),
  write: async ({ item, verified }) => {
    const { statement } = verifiedDossierSchema.parse(verified).behaviours[0] ?? behaviour;
    const { baseCommit } = workItemSchema.parse(item);
    return { changes: await act("write", { round: 1, sessionId: `keeper-${ITEM}-1`, baseCommit, prompt: `Lock in: ${statement}` }) };
  },
  check: ({ changes }) => {
    completeChangeSetSchema.parse(changes);
    return { checks: { allowedPaths: true, passingRuns: 3, canFail: true } };
  },
  publish: async ({ changes }) => {
    const { headCommit } = completeChangeSetSchema.parse(changes);
    const branch = branchFor(ITEM);
    await act("push", { branch, commit: headCommit });
    return { pull: await act("open-pr", { branch, headCommit, title: "Lock in append", body: `Token ${SECRET}` }) };
  },
  gate: async ({ pull }) => {
    const { number, headCommit } = pullRequestSchema.parse(pull);
    return { gate: await ports.sonar.gate({ pullRequest: number, headCommit }) };
  },
  merge: async ({ pull }) => {
    const { number, branch, headCommit } = pullRequestSchema.parse(pull);
    return { merged: await act("merge", { number, branch, headCommit }) };
  },
  record: ({ pull, gate, checks }) => {
    const { number, headCommit } = pullRequestSchema.parse(pull);
    const verdict = verdictSchema.parse({
      outcome: "merged",
      itemId: ITEM,
      pullRequest: number,
      headCommit,
      gate: gateSchema.parse(gate),
      checks,
    });
    if (night.ledger.verdictFor(ITEM) === undefined) night.ledger.verdict(verdict);
    return {};
  },
};

const names = Object.keys(steps);
const { workflow } = defineWorkflow({
  id: "keeper-item",
  name: "One work item",
  steps: [
    inputStep(),
    ...names.map((name, index) => toolStep(name, name, { arguments: { bag: index === 0 ? "{{input.bag}}" : `{{nodes.${names[index - 1] ?? ""}.content}}` } })),
    outputStep("final", { inputFrom: "nodes.record.content" }),
  ],
});

const tools = new ToolRegistry();
for (const [name, step] of Object.entries(steps)) {
  tools.register(
    tool({
      name,
      description: `Step ${name}`,
      inputSchema: { bag: "object" },
      execute: async (input: JsonObject) => {
        const bag = z.record(z.string(), z.unknown()).parse(input["bag"]);
        recordEffect(world, name, "started");
        await pause(`${name}:start`);
        const result = { ...bag, ...(await step(bag)) };
        recordEffect(world, name, "finished");
        await pause(`${name}:end`);
        return result as JsonObject;
      },
    }),
  );
}

const runner = new AgentWorkflowRunner({
  runtime: new OmegaRuntime({ tools }),
  onEvent: (event) => {
    if (event.kind !== "workflow.checkpointed" || event.checkpoint === undefined) return;
    night.checkpoints.save(ITEM, { workflowId: workflow.id, workflowRunId: event.workflowRunId, checkpoint: event.checkpoint });
  },
});

const saved = night.checkpoints.load(ITEM, workflow.id);
if (saved?.checkpoint.phase !== "finished") {
  const run =
    saved === undefined
      ? await runner.run(workflow, { input: { bag: {} } })
      : await runner.resume(workflow, { input: saved.checkpoint.state["input"] ?? null }, { checkpoint: saved.checkpoint });
  if (run.status !== "succeeded") throw new Error(`Workflow ended ${run.status}: ${JSON.stringify(run.steps.at(-1))}`);
}
night.close();
