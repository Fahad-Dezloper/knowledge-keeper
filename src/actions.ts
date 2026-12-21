/**
 * The things the crew does outside itself. The ledger records each one as intent, then done. `investigate`
 * spends model calls rather than changing the world: its done record keeps a restart from paying twice.
 */
import { z } from "zod";
import { commitSchema, completeChangeSetSchema, dossierSchema, skepticVerdictsSchema } from "./schemas.ts";

export const branchFor = (itemId: string): string => `keeper/${itemId}`;

const branchSchema = z.string().regex(/^keeper\/[a-z0-9-]+$/, "must be a keeper branch");
const numberSchema = z.int().positive();

export const pullRequestSchema = z.strictObject({
  number: numberSchema,
  branch: branchSchema,
  headCommit: commitSchema,
  state: z.enum(["open", "closed", "merged"]),
  mergeCommit: commitSchema.optional(),
});
export type PullRequest = z.infer<typeof pullRequestSchema>;

const modelsSchema = z.strictObject({ historian: z.string().min(1), skeptic: z.string().min(1) });

const detailSchemas = {
  investigate: z.strictObject({ baseCommit: commitSchema, models: modelsSchema }),
  write: z.strictObject({
    /** 1 for the first attempt, then one more for each repair. */
    round: numberSchema,
    sessionId: z.string().min(1),
    baseCommit: commitSchema,
    prompt: z.string().min(1),
  }),
  push: z.strictObject({
    branch: branchSchema,
    commit: commitSchema,
    /** What our last push left there. Any other commit on the branch is a conflict. */
    previousCommit: commitSchema.optional(),
  }),
  "open-pr": z.strictObject({ branch: branchSchema, headCommit: commitSchema, title: z.string().min(1), body: z.string() }),
  merge: z.strictObject({ number: numberSchema, branch: branchSchema, headCommit: commitSchema }),
};

const resultSchemas = {
  investigate: z.strictObject({
    dossier: dossierSchema,
    verdicts: skepticVerdictsSchema,
    handoffChain: z.array(z.string()),
    models: modelsSchema,
  }),
  write: completeChangeSetSchema,
  push: z.strictObject({ branch: branchSchema, commit: commitSchema }),
  "open-pr": pullRequestSchema,
  merge: z.strictObject({ number: numberSchema, headCommit: commitSchema, mergeCommit: commitSchema }),
};

export type ActionName = keyof typeof detailSchemas;
export const actionNameSchema = z.enum(["investigate", "write", "push", "open-pr", "merge"]);
export type ActionDetail<N extends ActionName> = { [K in ActionName]: z.infer<(typeof detailSchemas)[K]> }[N];
export type ActionResult<N extends ActionName> = { [K in ActionName]: z.infer<(typeof resultSchemas)[K]> }[N];

export const parseDetail = <N extends ActionName>(name: N, value: unknown): ActionDetail<N> =>
  detailSchemas[name].parse(value) as ActionDetail<N>;
export const parseResult = <N extends ActionName>(name: N, value: unknown): ActionResult<N> =>
  resultSchemas[name].parse(value) as ActionResult<N>;

/** The same action always gets the same id, also in a new process. Repairs write and push again, so those ids say which. */
export function actionId<N extends ActionName>(itemId: string, name: N, detail: ActionDetail<N>): string {
  const suffix = "round" in detail ? `/${detail.round}` : "commit" in detail ? `/${detail.commit}` : "";
  return `${itemId}/${name}${suffix}`;
}
