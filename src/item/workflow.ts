/**
 * One work item, SPEC section 4: select -> investigate -> verify -> write -> check -> publish -> gate ->
 * merge -> record, as a real Omega workflow. Each step's result is saved as a checkpoint before the next
 * starts, and every outside action goes through the ledger, so a kill and restart repeats only the step
 * that was running, and no outside action at all.
 *
 * `npm run item` and the kill test both run this; only their dependencies differ.
 */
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
import { branchFor, parseResult, pullRequestSchema, type ActionDetail, type ActionName, type ActionResult } from "../actions.ts";
import type { CheckOutcome } from "../checks/run-checks.ts";
import { applyVerdicts } from "../crew/skeptic.ts";
import type { Source } from "../evidence/sources.ts";
import type { Night } from "../night.ts";
import type { SonarPort } from "../ports.ts";
import { checkQuotes } from "../quote-check.ts";
import { runAction } from "../reconcile.ts";
import {
  completeChangeSetSchema,
  gateSchema,
  verdictSchema,
  verifiedDossierSchema,
  workItemSchema,
  type Verdict,
  type VerifiedDossier,
  type WorkItem,
} from "../schemas.ts";
import { buildScribePrompt, whyNoteFor } from "../scribe/prompt.ts";

export const STEP_NAMES = ["select", "investigate", "verify", "write", "check", "publish", "gate", "merge", "record"] as const;
export type StepName = (typeof STEP_NAMES)[number];
export const WORKFLOW_ID = "keeper-item";

export interface ItemDeps {
  readonly itemId: string;
  readonly night: Pick<Night, "ledger" | "context" | "checkpoints">;
  readonly sonar: SonarPort;
  readonly loadItem: () => WorkItem | Promise<WorkItem>;
  /** The collected sources, for the quote checker. */
  readonly sources: (item: WorkItem) => Promise<readonly Source[]>;
  /** The model ids, recorded with the investigation. */
  readonly models: { readonly historian: string; readonly skeptic: string };
  readonly prepareWorktree: (item: WorkItem) => Promise<string>;
  readonly checks: (changes: z.infer<typeof completeChangeSetSchema>, worktree: string) => Promise<CheckOutcome>;
  /** False for `npm run item`: nothing is pushed, opened or merged. */
  readonly publish: boolean;
  /** A hand-written VerifiedDossier in place of the Historian and the Skeptic. Its quotes are still checked. */
  readonly fixedDossier?: VerifiedDossier;
  /** The Scribe's round: a new round is a new Tirion session. 1 unless a single-item run asks for another. */
  readonly round?: number;
}

export const sessionIdFor = (itemId: string, round: number): string => `keeper-${itemId}-${String(round)}`;

/** What earlier steps found. It travels through Omega's checkpoints, so each step checks what it uses. */
type Bag = Readonly<Record<string, unknown>>;

export class ParkedActionError extends Error {
  override readonly name = "ParkedActionError";
}

const checkOutcomeSchema = z.union([
  z.object({ ok: z.literal(true), checks: z.object({ allowedPaths: z.literal(true), passingRuns: z.literal(3), canFail: z.literal(true) }) }).loose(),
  z.object({ ok: z.literal(false), reason: z.string() }).loose(),
]);

export function createItemSteps(deps: ItemDeps): Readonly<Record<StepName, (bag: Bag) => Promise<Bag> | Bag>> {
  const { itemId, night } = deps;
  async function act<N extends ActionName>(action: N, detail: ActionDetail<N>): Promise<ActionResult<N>> {
    const outcome = await runAction(night.ledger, night.context, itemId, action, detail);
    if (outcome.state === "parked") throw new ParkedActionError(`${action} is parked: ${outcome.reason}`);
    return outcome.result;
  }
  const item = (bag: Bag): WorkItem => workItemSchema.parse(bag["item"]);

  return {
    select: async () => {
      const selected = workItemSchema.parse(await deps.loadItem());
      if (selected.id !== itemId) throw new Error(`Selected ${selected.id}, expected ${itemId}`);
      return { item: selected };
    },
    investigate: async (bag) => {
      if (deps.fixedDossier !== undefined) return { investigation: null };
      return { investigation: await act("investigate", { baseCommit: item(bag).baseCommit, models: deps.models }) };
    },
    verify: async (bag) => {
      const sources = await deps.sources(item(bag));
      if (deps.fixedDossier !== undefined) {
        const fixed = verifiedDossierSchema.parse(deps.fixedDossier);
        // A hand-written dossier gets no free pass: its quotes go through the same checker.
        const checked = checkQuotes({ itemId: fixed.itemId, behaviours: fixed.behaviours, questions: fixed.questions }, sources);
        return { verified: { ...checked, rejected: [...fixed.rejected, ...checked.rejected] } };
      }
      const { dossier, verdicts } = parseResult("investigate", bag["investigation"]);
      return { verified: applyVerdicts(dossier, verdicts, sources) };
    },
    write: async (bag) => {
      const selected = item(bag);
      const verified = verifiedDossierSchema.parse(bag["verified"]);
      const worktree = await deps.prepareWorktree(selected);
      const prompt = buildScribePrompt(selected, verified);
      const round = deps.round ?? 1;
      const changes = await act("write", { round, sessionId: sessionIdFor(itemId, round), baseCommit: selected.baseCommit, prompt });
      return { changes, worktree };
    },
    check: async (bag) => {
      const outcome = await deps.checks(completeChangeSetSchema.parse(bag["changes"]), z.string().parse(bag["worktree"]));
      return { checks: outcome };
    },
    publish: async (bag) => {
      const checks = checkOutcomeSchema.parse(bag["checks"]);
      if (!deps.publish || !checks.ok) return { pull: null };
      const { headCommit } = completeChangeSetSchema.parse(bag["changes"]);
      const verified = verifiedDossierSchema.parse(bag["verified"]);
      const branch = branchFor(itemId);
      await act("push", { branch, commit: headCommit });
      const title = `Lock in ${item(bag).functionName}`;
      const body = [
        `Tests for ${String(verified.behaviours.length)} behaviours of \`${item(bag).functionName}\`, and the why-note ${whyNoteFor(itemId)}.`,
        ...verified.behaviours.map(({ statement }) => `- ${statement}`),
      ].join("\n");
      return { pull: await act("open-pr", { branch, headCommit, title, body }) };
    },
    gate: async (bag) => {
      if (bag["pull"] === null || bag["pull"] === undefined) return { gate: null };
      const { number, headCommit } = pullRequestSchema.parse(bag["pull"]);
      return { gate: (await deps.sonar.gate({ pullRequest: number, headCommit })).gate };
    },
    merge: async (bag) => {
      if (bag["gate"] === null || bag["gate"] === undefined) return { merged: null };
      const pull = pullRequestSchema.parse(bag["pull"]);
      const gate = gateSchema.parse(bag["gate"]);
      if (gate.status !== "OK" || gate.commit !== pull.headCommit) return { merged: null };
      return { merged: await act("merge", { number: pull.number, branch: pull.branch, headCommit: pull.headCommit }) };
    },
    record: (bag) => {
      if (night.ledger.verdictFor(itemId) !== undefined) return {};
      night.ledger.verdict(verdictFor(itemId, bag, deps.publish));
      return {};
    },
  };
}

function verdictFor(itemId: string, bag: Bag, publish: boolean): Verdict {
  const checks = checkOutcomeSchema.parse(bag["checks"]);
  if (!checks.ok) return verdictSchema.parse({ outcome: "parked", itemId, reason: `checks failed: ${checks.reason}` });
  if (!publish) return verdictSchema.parse({ outcome: "parked", itemId, reason: "single-item run: every check passed; not pushed or merged by design" });
  const pull = pullRequestSchema.parse(bag["pull"]);
  const gate = gateSchema.parse(bag["gate"]);
  if (bag["merged"] === null) {
    return verdictSchema.parse({ outcome: "parked", itemId, reason: `quality gate ${gate.status}`, pullRequest: pull.number, headCommit: pull.headCommit, gate });
  }
  return verdictSchema.parse({ outcome: "merged", itemId, pullRequest: pull.number, headCommit: pull.headCommit, gate, checks: checks.checks });
}

export interface RunItemOptions {
  readonly itemId: string;
  readonly night: Pick<Night, "checkpoints">;
  readonly steps: Readonly<Record<StepName, (bag: Bag) => Promise<Bag> | Bag>>;
  /** Wraps each step, for progress lines or the kill test's pauses. */
  readonly wrap?: (name: StepName, run: () => Promise<Bag>) => Promise<Bag>;
}

export type ItemRun = { readonly state: "already-finished" } | { readonly state: "finished"; readonly bag: Bag };

/** Starts the item's workflow, or resumes it from its last good checkpoint. A finished item is not run again. */
export async function runItem({ itemId, night, steps, wrap = (_name, run) => run() }: RunItemOptions): Promise<ItemRun> {
  const { workflow } = defineWorkflow({
    id: WORKFLOW_ID,
    name: "One work item",
    steps: [
      inputStep(),
      ...STEP_NAMES.map((name, index) => toolStep(name, name, { arguments: { bag: index === 0 ? "{{input.bag}}" : `{{nodes.${STEP_NAMES[index - 1] ?? ""}.content}}` } })),
      outputStep("final", { inputFrom: "nodes.record.content" }),
    ],
  });
  const tools = new ToolRegistry();
  // Omega keeps only a failed step's message. The error itself says whether it was a pause or an unknown result.
  let thrown: unknown;
  for (const name of STEP_NAMES) {
    tools.register(
      tool({
        name,
        description: `Step ${name}`,
        inputSchema: { bag: "object" },
        execute: async (input: JsonObject) => {
          const bag = z.record(z.string(), z.unknown()).parse(input["bag"]);
          try {
            const result = await wrap(name, async () => ({ ...bag, ...(await steps[name](bag)) }));
            return result as JsonObject;
          } catch (error) {
            thrown = error;
            throw error;
          }
        },
      }),
    );
  }
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    onEvent: (event) => {
      if (event.kind !== "workflow.checkpointed" || event.checkpoint === undefined) return;
      // A failed step keeps the last good checkpoint, so running again retries that step.
      if (event.checkpoint.phase === "failed") return;
      night.checkpoints.save(itemId, { workflowId: workflow.id, workflowRunId: event.workflowRunId, checkpoint: event.checkpoint });
    },
  });
  const saved = night.checkpoints.load(itemId, workflow.id);
  if (saved?.checkpoint.phase === "finished") return { state: "already-finished" };
  const run =
    saved === undefined
      ? await runner.run(workflow, { input: { bag: {} } })
      : await runner.resume(workflow, { input: saved.checkpoint.state["input"] ?? null }, { checkpoint: saved.checkpoint });
  if (run.status !== "succeeded") {
    if (thrown instanceof Error) throw thrown;
    const failed = run.steps.find((step) => step.status === "failed");
    throw new StepFailedError(failed?.error ?? `Workflow ended ${run.status}`, failed?.nodeId);
  }
  const output = run.steps.find((step) => step.nodeId === "record")?.output;
  return { state: "finished", bag: (output ?? {}) as Bag };
}

export class StepFailedError extends Error {
  override readonly name = "StepFailedError";
  readonly step: string | undefined;
  constructor(message: string, step: string | undefined) {
    super(message);
    this.step = step;
  }
}
