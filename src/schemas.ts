/** What the crew members hand to each other. Unknown fields are refused, so a typo cannot pass silently. */
import { z } from "zod";

/** Safe as a branch name, a folder name and part of a session id. */
export const itemIdSchema = z
  .string()
  .max(60)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must be a lower-case slug");

/** A workflow's checkpoint key: an item id, `<id>-retry` for a new attempt, or `<id>#retry` for the gate only. */
export const workflowKeySchema = z
  .string()
  .max(70)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*(?:#retry)?$/, "must be an item id, optionally with #retry");

export const commitSchema = z.string().regex(/^[0-9a-f]{40}$/, "must be a full commit id");

const textSchema = z.string().regex(/\S/, "must not be blank");

export const repoPathSchema = textSchema.refine(
  (path) => !/^[/\\]|\\|\0|^[a-z]:/i.test(path) && !path.split("/").some((part) => part === "" || part === "." || part === ".."),
  "must be a plain path inside the repository",
);

const shareSchema = z.number().min(0).max(1);

export const workItemSchema = z.strictObject({
  id: itemIdSchema,
  file: repoPathSchema,
  functionName: textSchema,
  baseCommit: commitSchema,
  score: z.number().nonnegative(),
  /** Measured or left out. A missing number is never replaced by a guess. */
  signals: z.strictObject({
    ownershipShare: shareSchema.optional(),
    lineCoverage: shareSchema.optional(),
    complexity: z.int().nonnegative().optional(),
    openIssues: z.int().nonnegative().optional(),
    /** SonarQube measures complexity per file only, so it is kept apart from the function's own count. */
    fileComplexity: z.int().nonnegative().optional(),
  }),
});

const pointerSchema = z.string().regex(/^[1-9]\d*$/, "must be a number");

/** A claim about why, with the exact words that support it. */
export const reasonSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("commit"), id: commitSchema, quote: textSchema }),
  z.strictObject({ kind: z.literal("pr"), id: pointerSchema, quote: textSchema }),
  z.strictObject({ kind: z.literal("issue"), id: pointerSchema, quote: textSchema }),
]);

const behaviourSchema = z.strictObject({
  id: itemIdSchema,
  statement: textSchema,
  looksWrong: z.boolean(),
  reasons: z.array(reasonSchema),
});

const questionSchema = z.strictObject({ behaviourId: itemIdSchema, text: textSchema });

const dossierShape = {
  itemId: itemIdSchema,
  behaviours: z.array(behaviourSchema).min(1),
  questions: z.array(questionSchema),
};

interface DossierLike {
  readonly behaviours: readonly { readonly id: string }[];
  readonly questions: readonly { readonly behaviourId: string }[];
}

const uniqueBehaviours = ({ behaviours }: DossierLike): boolean =>
  new Set(behaviours.map(({ id }) => id)).size === behaviours.length;

const knownQuestions = ({ behaviours, questions }: DossierLike): boolean =>
  questions.every(({ behaviourId }) => behaviours.some(({ id }) => id === behaviourId));

export const dossierSchema = z
  .strictObject(dossierShape)
  .refine(uniqueBehaviours, "behaviour ids must be unique")
  .refine(knownQuestions, "a question must be about a behaviour in this dossier");

export const verifiedDossierSchema = z
  .strictObject({
    ...dossierShape,
    rejected: z.array(z.strictObject({ behaviourId: itemIdSchema, reason: reasonSchema, why: textSchema })),
  })
  .refine(uniqueBehaviours, "behaviour ids must be unique")
  .refine(knownQuestions, "a question must be about a behaviour in this dossier")
  .refine(
    ({ behaviours, questions }) =>
      behaviours.every(({ id, reasons }) => reasons.length > 0 || questions.some(({ behaviourId }) => behaviourId === id)),
    "a behaviour without a supported reason needs a question",
  );

/** The Skeptic's answer: a verdict for each of the Historian's reasons. It can only take reasons away. */
export const skepticVerdictsSchema = z.strictObject({
  verdicts: z.array(
    z.strictObject({
      behaviourId: itemIdSchema,
      /** The reason's place in that behaviour's list, from 0. */
      reasonIndex: z.int().nonnegative(),
      keep: z.boolean(),
      why: z.string().min(1).max(500),
    }),
  ),
});

/**
 * What the Scribe says it wrote, as structured output. Only a claim: code checks every part of it against
 * git and by running the tests. `breakWith` is the one change to the source that should make the test fail.
 */
export const scribeTestSchema = z.strictObject({
  file: repoPathSchema,
  /** The test's title, as passed to `it(...)`. */
  name: textSchema,
  behaviourId: itemIdSchema,
  breakWith: z.strictObject({ file: repoPathSchema, find: z.string().min(1), replace: z.string() }),
});
export const scribeReportSchema = z.strictObject({
  tests: z.array(scribeTestSchema).min(1),
  whyNote: repoPathSchema,
});

const changeSetShape = {
  itemId: itemIdSchema,
  /** Our id, which is enough to resume. */
  sessionId: textSchema,
  baseCommit: commitSchema,
};
const tirionSessionIdSchema = z.string().regex(/^sess_[0-9a-f]+$/, "must be a Tirion session id");

export const completeChangeSetSchema = z.strictObject({
  ...changeSetShape,
  result: z.literal("complete"),
  tirionSessionId: tirionSessionIdSchema,
  headCommit: commitSchema,
  /** Read from git. Tirion can exit 0 with every edit failed, so a complete result needs a change. */
  changedFiles: z.array(repoPathSchema).min(1),
  model: textSchema,
  /** Missing when Tirion gave no valid structured result. The check step then parks the item. */
  report: scribeReportSchema.optional(),
});

/** `unknown` means the result file was missing or partial. It does not mean the work failed. */
export const changeSetSchema = z.discriminatedUnion("result", [
  completeChangeSetSchema,
  z.strictObject({
    ...changeSetShape,
    result: z.literal("unknown"),
    tirionSessionId: tirionSessionIdSchema.optional(),
    headCommit: commitSchema.optional(),
    changedFiles: z.array(repoPathSchema),
    model: textSchema.optional(),
  }),
]);

export const gateSchema = z.strictObject({
  status: z.enum(["OK", "ERROR", "NONE"]),
  commit: commitSchema,
});

const pullNumberSchema = z.int().positive();
/** How many Scribe rounds the item used: 1, plus one per repair. */
const roundsSchema = z.int().min(1).max(99);

/** Rule 5: nothing counts as merged unless every check held for the commit that was merged. */
export const verdictSchema = z.discriminatedUnion("outcome", [
  z
    .strictObject({
      outcome: z.literal("merged"),
      itemId: itemIdSchema,
      pullRequest: pullNumberSchema,
      headCommit: commitSchema,
      gate: gateSchema.extend({ status: z.literal("OK") }),
      checks: z.strictObject({
        allowedPaths: z.literal(true),
        passingRuns: z.literal(3),
        canFail: z.literal(true),
      }),
      ci: z.strictObject({ status: z.literal("success"), commit: commitSchema }),
      rounds: roundsSchema.optional(),
    })
    .refine(({ gate, headCommit }) => gate.commit === headCommit, "the gate must be for the merged commit")
    .refine(({ ci, headCommit }) => ci.commit === headCommit, "CI must be green for the merged commit"),
  z.strictObject({
    outcome: z.literal("parked"),
    itemId: itemIdSchema,
    reason: textSchema,
    pullRequest: pullNumberSchema.optional(),
    headCommit: commitSchema.optional(),
    gate: gateSchema.optional(),
    rounds: roundsSchema.optional(),
  }),
  z.strictObject({ outcome: z.literal("gave-up"), itemId: itemIdSchema, reason: textSchema }),
]);

export type WorkItem = z.infer<typeof workItemSchema>;
export type Reason = z.infer<typeof reasonSchema>;
export type Dossier = z.infer<typeof dossierSchema>;
export type VerifiedDossier = z.infer<typeof verifiedDossierSchema>;
export type ChangeSet = z.infer<typeof changeSetSchema>;
export type CompleteChangeSet = z.infer<typeof completeChangeSetSchema>;
export type SkepticVerdicts = z.infer<typeof skepticVerdictsSchema>;
export type ScribeTest = z.infer<typeof scribeTestSchema>;
export type ScribeReport = z.infer<typeof scribeReportSchema>;
export type Gate = z.infer<typeof gateSchema>;
export type Verdict = z.infer<typeof verdictSchema>;
