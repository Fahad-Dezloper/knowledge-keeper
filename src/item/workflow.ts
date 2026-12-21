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
  type AgentWorkflowStreamEvent,
  type JsonObject,
  type TraceEvent,
  type TraceSink,
} from "@future-agi/omega-core";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { actionId, branchFor, parseDetail, parseResult, pullRequestSchema, type ActionDetail, type ActionName, type ActionResult } from "../actions.ts";
import type { CheckOutcome } from "../checks/run-checks.ts";
import { applyVerdicts } from "../crew/skeptic.ts";
import type { Source } from "../evidence/sources.ts";
import type { Night } from "../night.ts";
import { gateResultSchema, judgeHead, realClock, runGate, type Clock, type GateResult, type GateTiming } from "../gate/gatekeeper.ts";
import type { CiPort, SonarPort } from "../ports.ts";
import { checkQuotes } from "../quote-check.ts";
import { runAction } from "../reconcile.ts";
import {
  completeChangeSetSchema,
  verdictSchema,
  verifiedDossierSchema,
  workItemSchema,
  type Verdict,
  type VerifiedDossier,
  type WorkItem,
} from "../schemas.ts";
import { buildRepairPrompt, buildScribePrompt, whyNoteFor } from "../scribe/prompt.ts";

export const STEP_NAMES = ["select", "investigate", "verify", "write", "check", "publish", "gate", "merge", "record"] as const;
export type StepName = (typeof STEP_NAMES)[number];
export const WORKFLOW_ID = "keeper-item";

export interface ItemDeps {
  readonly itemId: string;
  /**
   * The id the ledger's actions, the Scribe's sessions and the branch use. The item's own id, except on a
   * retry with a new session: `<id>-retry`, which pushes `keeper/<id>-retry`.
   */
  readonly key?: string;
  readonly night: Pick<Night, "ledger" | "context" | "checkpoints">;
  readonly sonar: SonarPort;
  readonly ci: CiPort;
  /** How long the Gatekeeper waits for CI and SonarQube, and how many repair rounds it may ask for (2). */
  readonly gate: { readonly timing: GateTiming; readonly maxRepairs?: number; readonly clock?: Clock; readonly report?: (line: string) => void };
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
  /**
   * A retry of the gate and merge only, for an item parked with an open pull request: the finished run's
   * last bag. The steps before the gate pass it on without doing anything again.
   */
  readonly retryGateFrom?: Bag;
  /**
   * Why the pull request's moved head may not stand in for the commit the local checks passed, or undefined
   * when it may: an update of the branch with its base and nothing else (`src/gate/adopt.ts`). Without it a
   * moved head is never judged.
   */
  readonly adoptHead?: (checked: string, head: string) => Promise<string | undefined>;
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

export type ItemSteps = Readonly<Record<StepName, (bag: Bag) => Promise<Bag> | Bag>>;

export function createItemSteps(deps: ItemDeps): ItemSteps {
  const { itemId, night } = deps;
  const key = deps.key ?? itemId;
  async function act<N extends ActionName>(action: N, detail: ActionDetail<N>): Promise<ActionResult<N>> {
    const outcome = await runAction(night.ledger, night.context, key, action, detail);
    if (outcome.state === "parked") throw new ParkedActionError(`${action} is parked: ${outcome.reason}`);
    return outcome.result;
  }
  const item = (bag: Bag): WorkItem => workItemSchema.parse(bag["item"]);
  const retryGate = deps.retryGateFrom;
  /** A retry may replace the earlier verdict, once: a run of the same retry again writes the same verdict, so nothing. */
  const retry = retryGate !== undefined || key !== itemId;
  const passOn = (): Bag => ({});

  const steps: Record<StepName, (bag: Bag) => Promise<Bag> | Bag> = {
    select: async () => {
      const selected = workItemSchema.parse(await deps.loadItem());
      if (selected.id !== itemId) throw new Error(`Selected ${selected.id}, expected ${itemId}`);
      if (retryGate !== undefined) {
        if (workItemSchema.parse(retryGate["item"]).id !== itemId) throw new Error(`The saved run is not for ${itemId}`);
        if (bagPull(retryGate) === undefined) throw new Error(`The saved run of ${itemId} has no pull request to retry the gate on`);
        return { ...retryGate, item: selected };
      }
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
      const changes = await act("write", { round, sessionId: sessionIdFor(key, round), baseCommit: selected.baseCommit, prompt });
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
      const branch = branchFor(key);
      await act("push", { branch, commit: headCommit });
      const title = `Lock in ${item(bag).functionName}`;
      const body = [
        `Tests for ${String(verified.behaviours.length)} behaviours of \`${item(bag).functionName}\`, and the why-note ${whyNoteFor(itemId)}.`,
        ...verified.behaviours.map(({ statement }) => `- ${statement}`),
      ].join("\n");
      return { pull: await act("open-pr", { branch, headCommit, title, body }) };
    },
    gate: async (bag) => {
      if (bag["pull"] === null || bag["pull"] === undefined) return { gateResult: null };
      let pull = pullRequestSchema.parse(bag["pull"]);
      const selected = item(bag);
      let changes = completeChangeSetSchema.parse(bag["changes"]);
      let checks: unknown = bag["checks"];
      const writeIdFor = (round: number): string => actionId(key, "write", { round, sessionId: sessionIdFor(key, round), baseCommit: selected.baseCommit, prompt: "-" });
      const firstRound = deps.round ?? 1;
      // The operator may have brought the branch up to date with its base, once or more, which moves the
      // head past the commit the local checks passed. Read again after a restart or on a gate retry, so the
      // same head is adopted the same way, always measured from the checked commit.
      let adopted: z.infer<typeof adoptedSchema> | undefined;
      let notAdopted: string | undefined;
      if (deps.adoptHead !== undefined && night.ledger.action(writeIdFor(firstRound + 1)) === undefined) {
        const pr = `pull request #${String(pull.number)}`;
        const checked = changes.headCommit;
        const current = (await night.context.github.pullRequests(pull.branch)).find(({ number }) => number === pull.number);
        if (current?.state === "open" && current.headCommit !== checked) {
          const refused = await deps.adoptHead(checked, current.headCommit);
          if (refused === undefined) {
            deps.gate.report?.(`${pr} moved from ${checked.slice(0, 12)} to ${current.headCommit.slice(0, 12)}, merges of the base branch that leave the item's files as checked: judging the new head, with no repair rounds`);
            adopted = { from: checked, to: current.headCommit };
            pull = { ...pull, headCommit: current.headCommit };
          } else {
            // GitHub may still show an older head for a moment: the gate waits for the checked one, as before.
            notAdopted = `${pr} shows ${current.headCommit}, which the Gatekeeper does not adopt: ${refused}`;
            deps.gate.report?.(notAdopted);
            pull = { ...pull, headCommit: checked };
          }
        }
      }
      const judgeDeps = { github: night.context.github, ci: deps.ci, sonar: deps.sonar, timing: deps.gate.timing, clock: deps.gate.clock ?? realClock, ...(deps.gate.report ? { report: deps.gate.report } : {}) };
      const result = await runGate({
        head: pull.headCommit,
        round: firstRound,
        // A repair would be written on the checked commit, not on the adopted merge.
        maxRepairs: adopted === undefined ? (deps.gate.maxRepairs ?? 2) : 0,
        judge: (head) => judgeHead(judgeDeps, pull, head),
        repairStarted: (round) => night.ledger.action(writeIdFor(round)) !== undefined,
        repair: async (round, failures, head) => {
          const worktree = await deps.prepareWorktree(selected);
          // After a restart the failures are read again and may differ in detail. The round's first prompt stands.
          const known = night.ledger.action(writeIdFor(round));
          const prompt = known === undefined ? buildRepairPrompt(selected, round, failures) : parseDetail("write", known.detail).prompt;
          deps.gate.report?.(`repair round ${String(round)}: sending ${String(failures.length)} failure lines back to the Scribe`);
          changes = await act("write", { round, sessionId: sessionIdFor(key, round), baseCommit: selected.baseCommit, prompt });
          if (changes.headCommit === head) return { state: "parked", reason: `repair round ${String(round)} changed nothing` };
          const outcome = await deps.checks(changes, worktree);
          checks = outcome;
          if (!outcome.ok) return { state: "parked", reason: `checks failed after repair round ${String(round)}: ${outcome.reason}` };
          await act("push", { branch: pull.branch, commit: changes.headCommit, previousCommit: head });
          return { state: "pushed", head: changes.headCommit };
        },
      });
      const gateResult: GateResult = result.state === "parked" && notAdopted !== undefined ? { ...result, reason: `${result.reason}; ${notAdopted}` } : result;
      return { gateResult, pull: { ...pull, headCommit: result.head }, changes, checks, adopted: adopted ?? null };
    },
    merge: async (bag) => {
      if (bag["gateResult"] === null || bag["gateResult"] === undefined) return { merged: null };
      const result = gateResultSchema.parse(bag["gateResult"]);
      if (result.state !== "passed") return { merged: null };
      const refused = mergeRefusal(bag);
      if (refused !== undefined) return { merged: null, mergeRefused: refused };
      const pull = pullRequestSchema.parse(bag["pull"]);
      return { merged: await act("merge", { number: pull.number, branch: pull.branch, headCommit: pull.headCommit }) };
    },
    record: (bag) => {
      const known = night.ledger.verdictFor(itemId);
      if (known !== undefined) {
        if (!retry || known.outcome === "merged") return {};
        const verdict = verdictFor(itemId, bag, deps.publish);
        if (!isDeepStrictEqual(known, night.ledger.normalize(verdict))) night.ledger.verdict(verdict);
        return {};
      }
      night.ledger.verdict(verdictFor(itemId, bag, deps.publish));
      return {};
    },
  };
  if (retryGate !== undefined) {
    for (const name of ["investigate", "verify", "write", "check", "publish"] as const) steps[name] = passOn;
  }
  return steps;
}

/** The checked commit and the moved head the gate adopted in its place. */
const adoptedSchema = z.strictObject({ from: z.string(), to: z.string() });

const bagPull = (bag: Bag): z.infer<typeof pullRequestSchema> | undefined => {
  const parsed = pullRequestSchema.safeParse(bag["pull"]);
  return parsed.success ? parsed.data : undefined;
};

/**
 * Rule 5, checked once more right before the merge, on what the earlier steps saved: every rule must hold
 * for the one commit that would be merged. Undefined when it may merge, else why not.
 */
export function mergeRefusal(bag: Bag): string | undefined {
  const result = gateResultSchema.safeParse(bag["gateResult"]);
  const pull = pullRequestSchema.safeParse(bag["pull"]);
  const checks = checkOutcomeSchema.safeParse(bag["checks"]);
  const changes = completeChangeSetSchema.safeParse(bag["changes"]);
  if (!result.success || result.data.state !== "passed") return "the gate did not pass";
  if (!pull.success || pull.data.state !== "open") return "no open pull request";
  if (!checks.success || !checks.data.ok) return "the local checks did not pass";
  if (!changes.success) return "no complete change set";
  const head = pull.data.headCommit;
  const adopted = adoptedSchema.safeParse(bag["adopted"]);
  const adoptedHead = adopted.success && adopted.data.from === changes.data.headCommit && adopted.data.to === head;
  if (changes.data.headCommit !== head && !adoptedHead) return `the local checks ran on ${changes.data.headCommit}, not the head ${head}`;
  if (result.data.head !== head) return `the gate judged ${result.data.head}, not the head ${head}`;
  if (result.data.ci.commit !== head) return `CI was green for ${result.data.ci.commit}, not the head ${head}`;
  if (result.data.gate.commit !== head) return `the quality gate was OK for ${result.data.gate.commit}, not the head ${head}`;
  return undefined;
}

function verdictFor(itemId: string, bag: Bag, publish: boolean): Verdict {
  const checks = checkOutcomeSchema.parse(bag["checks"]);
  const result = bag["gateResult"] === null || bag["gateResult"] === undefined ? undefined : gateResultSchema.parse(bag["gateResult"]);
  const pull = bag["pull"] === null || bag["pull"] === undefined ? undefined : pullRequestSchema.parse(bag["pull"]);
  const at = pull === undefined ? {} : { pullRequest: pull.number, headCommit: pull.headCommit };
  const rounds = result === undefined ? {} : { rounds: result.rounds };
  if (!checks.ok) return verdictSchema.parse({ outcome: "parked", itemId, reason: `checks failed: ${checks.reason}`, ...at, ...rounds });
  if (!publish) return verdictSchema.parse({ outcome: "parked", itemId, reason: "single-item run: every check passed; not pushed or merged by design" });
  if (pull === undefined || result === undefined) return verdictSchema.parse({ outcome: "parked", itemId, reason: "no pull request was opened" });
  if (result.state === "parked") return verdictSchema.parse({ outcome: "parked", itemId, reason: result.reason, ...at, ...rounds, ...(result.gate ? { gate: result.gate } : {}) });
  if (bag["merged"] === null || bag["merged"] === undefined) {
    const why = typeof bag["mergeRefused"] === "string" ? bag["mergeRefused"] : "not merged";
    return verdictSchema.parse({ outcome: "parked", itemId, reason: `merge refused: ${why}`, ...at, ...rounds, gate: result.gate });
  }
  const ci = { status: result.ci.status, commit: result.ci.commit };
  return verdictSchema.parse({ outcome: "merged", itemId, ...at, gate: result.gate, checks: checks.checks, ci, ...rounds });
}

export interface RunItemOptions {
  readonly itemId: string;
  readonly night: Pick<Night, "checkpoints">;
  readonly steps: ItemSteps;
  /** Wraps each step, for progress lines or the kill test's pauses. */
  readonly wrap?: (name: StepName, run: () => Promise<Bag>) => Promise<Bag>;
  /** Gets Omega's trace events and, through `workflowEvent`, the workflow's own events. */
  readonly trace?: TraceSink;
  readonly workflowEvent?: (event: AgentWorkflowStreamEvent) => TraceEvent;
}

export type ItemRun = { readonly state: "already-finished" } | { readonly state: "finished"; readonly bag: Bag };

/** Starts the item's workflow, or resumes it from its last good checkpoint. A finished item is not run again. */
export async function runItem({ itemId, night, steps, wrap = (_name, run) => run(), trace, workflowEvent }: RunItemOptions): Promise<ItemRun> {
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
    runtime: new OmegaRuntime(trace === undefined ? { tools } : { tools, trace, autoTracing: false }),
    onEvent: async (event) => {
      if (trace !== undefined && workflowEvent !== undefined) await trace.record(workflowEvent(event));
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

/**
 * The last bag of an item's finished run, which a gate-only retry starts from: undefined unless the
 * workflow under `key` finished.
 */
export function finishedBag(checkpoints: Pick<Night["checkpoints"], "load">, key: string): Bag | undefined {
  const saved = checkpoints.load(key, WORKFLOW_ID);
  if (saved?.checkpoint.phase !== "finished") return undefined;
  const record = (saved.checkpoint.state["nodes"] as Record<string, { content?: unknown }> | undefined)?.["record"]?.content;
  return typeof record === "object" && record !== null ? (record as Bag) : undefined;
}

export class StepFailedError extends Error {
  override readonly name = "StepFailedError";
  readonly step: string | undefined;
  constructor(message: string, step: string | undefined) {
    super(message);
    this.step = step;
  }
}
