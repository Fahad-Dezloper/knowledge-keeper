/**
 * Text gathered from commits, pull requests and issues. All of it was written by other people, so it
 * is data only: it is stored and passed with its origin, never placed into instructions, and nothing
 * in it changes what the code decides.
 */
import { z } from "zod";
import { commitSchema } from "../schemas.ts";

export const numberIdSchema = z.string().regex(/^[1-9]\d{0,6}$/, "must be a pull request or issue number");

const partSchema = z.strictObject({
  field: z.enum(["message", "title", "body", "comment", "review-comment"]),
  text: z.string(),
});

const common = {
  /** `owner/name` on GitHub, or `target` for the local clone. */
  repo: z.string().min(1),
  fetchedAt: z.iso.datetime(),
  untrusted: z.literal(true),
  /** Searched one at a time, so a quote never spans the end of one part and the start of the next. */
  parts: z.array(partSchema),
};

export const commitSourceSchema = z.strictObject({ kind: z.literal("commit"), id: commitSchema, ...common });
export const threadSourceSchema = z.strictObject({
  kind: z.enum(["pr", "issue"]),
  id: numberIdSchema,
  ...common,
  state: z.enum(["open", "closed", "merged"]),
  mergeCommit: commitSchema.nullable(),
});
export const sourceSchema = z.discriminatedUnion("kind", [commitSourceSchema, threadSourceSchema]);

/** A number that GitHub says does not exist. Cached, so it is not asked for again. */
export const missingSchema = z.strictObject({ kind: z.literal("missing"), id: numberIdSchema, repo: z.string().min(1), fetchedAt: z.iso.datetime(), reason: z.string() });

export type Source = z.infer<typeof sourceSchema>;
export type CommitSource = z.infer<typeof commitSourceSchema>;
export type ThreadSource = z.infer<typeof threadSourceSchema>;
export type Missing = z.infer<typeof missingSchema>;
