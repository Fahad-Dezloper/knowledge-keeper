import { isDeepStrictEqual } from "node:util";
import { actionId, parseDetail, parseResult, type ActionDetail, type ActionName, type ActionResult } from "./actions.ts";
import type { Ledger } from "./ledger.ts";
import type { ActionContext } from "./ports.ts";

/** What the outside world says about an action the ledger only has an intent for. */
export type Observation<N extends ActionName> =
  | { readonly state: "happened"; readonly result: ActionResult<N> }
  | { readonly state: "did-not-happen" }
  | { readonly state: "unclear"; readonly reason: string };

/** Tirion ended without a complete result. The intent stays open, so the next try continues the session. */
export class UnknownResultError extends Error {
  override readonly name = "UnknownResultError";
}

interface Handler<N extends ActionName> {
  readonly observe: (context: ActionContext, itemId: string, detail: ActionDetail<N>) => Promise<Observation<N>>;
  readonly act: (context: ActionContext, itemId: string, detail: ActionDetail<N>) => Promise<ActionResult<N>>;
}

const didNotHappen = { state: "did-not-happen" } as const;
const unclear = (reason: string) => ({ state: "unclear", reason }) as const;

const handlers: { readonly [N in ActionName]: Handler<N> } = {
  investigate: {
    // Model replies leave nothing to look at. Without a done record the calls are made again: the step that
    // was running runs again, which SPEC section 4 expects. A done record means they are never paid twice.
    observe: () => Promise.resolve(didNotHappen),
    act: ({ investigator }, itemId, detail) => investigator.investigate(itemId, detail),
  },
  write: {
    // Leftover processes are stopped before anything is reconciled, so nothing is still writing here.
    observe: async ({ tirion }, itemId, detail) => {
      const changes = await tirion.inspect({ itemId, ...detail });
      return changes.result === "complete" ? { state: "happened", result: changes } : didNotHappen;
    },
    act: async ({ tirion, processes }, itemId, detail) => {
      const request = { itemId, ...detail };
      await processes.track(itemId, (env) => tirion.run(request, env));
      const changes = await tirion.inspect(request);
      if (changes.result !== "complete") throw new UnknownResultError(`Tirion left no complete result for ${itemId}, round ${detail.round}`);
      return changes;
    },
  },
  push: {
    observe: async ({ git }, _itemId, { branch, commit, previousCommit }) => {
      const head = await git.remoteHead(branch);
      if (head === commit) return { state: "happened", result: { branch, commit } };
      if (head === previousCommit) return didNotHappen;
      return unclear(head === undefined ? `${branch} is gone from the remote` : `${branch} has an unexpected commit ${head}`);
    },
    act: async ({ git }, _itemId, { branch, commit }) => {
      await git.push({ branch, commit });
      return { branch, commit };
    },
  },
  "open-pr": {
    observe: async ({ github }, _itemId, { branch, headCommit }) => {
      const found = await github.pullRequests(branch);
      const [pull] = found;
      if (pull === undefined) return didNotHappen;
      if (found.length > 1) return unclear(`${branch} has ${found.length} pull requests`);
      if (pull.state === "closed") return unclear(`Pull request ${pull.number} was closed without merging`);
      if (pull.headCommit !== headCommit) return unclear(`Pull request ${pull.number} has an unexpected commit ${pull.headCommit}`);
      return { state: "happened", result: pull };
    },
    act: ({ github }, _itemId, detail) => github.openPullRequest(detail),
  },
  merge: {
    observe: async ({ github }, _itemId, { number, branch, headCommit }) => {
      const pull = (await github.pullRequests(branch)).find((candidate) => candidate.number === number);
      if (pull === undefined) return unclear(`Pull request ${number} was not found`);
      if (pull.headCommit !== headCommit) return unclear(`Pull request ${number} has an unexpected commit ${pull.headCommit}`);
      if (pull.state === "open") return didNotHappen;
      if (pull.state === "closed" || pull.mergeCommit === undefined) return unclear(`Pull request ${number} was closed without a merge commit`);
      return { state: "happened", result: { number, headCommit, mergeCommit: pull.mergeCommit } };
    },
    act: async ({ github }, _itemId, { number, headCommit }) => ({
      number,
      headCommit,
      mergeCommit: (await github.merge({ number, headCommit })).mergeCommit,
    }),
  },
};

export type ActionOutcome<N extends ActionName> =
  | { readonly state: "finished"; readonly how: "reused" | "observed" | "acted"; readonly result: ActionResult<N> }
  | { readonly state: "parked"; readonly reason: string };

/**
 * The only way the crew acts on the outside world. An intent is on disk before the action and a done
 * after it. If an earlier process left only the intent, the outside world decides whether to act.
 */
export async function runAction<N extends ActionName>(
  ledger: Ledger,
  context: ActionContext,
  itemId: string,
  action: N,
  detail: ActionDetail<N>,
): Promise<ActionOutcome<N>> {
  const id = actionId(itemId, action, detail);
  const handler: Handler<N> = handlers[action];
  const park = (reason: string): ActionOutcome<N> => ({ state: "parked", reason });
  const known = ledger.action(id);
  if (known === undefined) {
    ledger.intent(itemId, action, detail);
  } else if (!isDeepStrictEqual(known.detail, ledger.normalize(detail))) {
    return park(`The ledger already has ${id} with other details`);
  } else if (known.result !== undefined) {
    return { state: "finished", how: "reused", result: parseResult(action, known.result) };
  } else {
    const seen = await handler.observe(context, itemId, detail);
    if (seen.state === "unclear") {
      ledger.parked(id, seen.reason);
      return park(seen.reason);
    }
    if (seen.state === "happened") {
      ledger.done(id, seen.result, "observed");
      return { state: "finished", how: "observed", result: seen.result };
    }
  }
  const result = await handler.act(context, itemId, detail);
  ledger.done(id, result, "acted");
  return { state: "finished", how: "acted", result };
}

export interface Reconciled {
  readonly id: string;
  readonly state: Observation<ActionName>["state"];
  readonly reason?: string;
}

/**
 * After a restart: for every intent without done, asks the outside world what happened. It never acts.
 * What did not happen stays open, and the step that wanted it acts when the workflow resumes.
 */
export async function reconcile(ledger: Ledger, context: ActionContext): Promise<readonly Reconciled[]> {
  const report: Reconciled[] = [];
  for (const { id, itemId, action, detail } of ledger.openActions()) {
    const seen = await observe(context, itemId, action, detail);
    if (seen.state === "happened") ledger.done(id, seen.result, "observed");
    if (seen.state === "unclear") ledger.parked(id, seen.reason);
    report.push({ id, state: seen.state, ...(seen.state === "unclear" ? { reason: seen.reason } : {}) });
  }
  return report;
}

function observe<N extends ActionName>(context: ActionContext, itemId: string, action: N, detail: unknown): Promise<Observation<N>> {
  const handler: Handler<N> = handlers[action];
  return handler.observe(context, itemId, parseDetail(action, detail));
}
