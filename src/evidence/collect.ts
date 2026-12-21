/**
 * For one function: the commits that touched its lines, and the pull requests or issues those commits
 * name. Git is read locally; GitHub only through the read-only `gh` wrapper. Both are cached on disk.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { runChecked, runCommand, type RunCommand } from "../command.ts";
import { replaceFile } from "../files.ts";
import { GhNotFound, type GhReader } from "../gh.ts";
import { commitSchema } from "../schemas.ts";
import { commitSourceSchema, missingSchema, numberIdSchema, threadSourceSchema, type CommitSource, type Missing, type ThreadSource } from "./sources.ts";

export interface FunctionLocation {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  /** The commit the line numbers belong to. */
  readonly commit: string;
}

export interface EvidenceDeps {
  readonly repo: string;
  readonly cacheDir: string;
  readonly upstreamRepo: string;
  readonly gh: GhReader;
  readonly run?: RunCommand;
  readonly now?: () => Date;
}

export interface Evidence {
  readonly commits: readonly CommitSource[];
  readonly threads: readonly ThreadSource[];
  readonly missing: readonly Missing[];
  /** Could not be read this time, for example a network error. Not cached, so a later run tries again. */
  readonly unreadable: readonly { readonly id: string; readonly reason: string }[];
}

/**
 * `#123` and `(#123)`, but not `&#123;`, `abc#123` or a URL fragment. The text is untrusted, so the
 * numbers are checked again before they reach a `gh` path.
 */
export function referencedNumbers(message: string): string[] {
  const found = new Set<string>();
  for (const match of message.matchAll(/(?<![\w&/#])#([1-9]\d{0,6})\b(?!;)/g)) {
    const number = match[1];
    if (number !== undefined && numberIdSchema.safeParse(number).success) found.add(number);
  }
  return [...found].sort((a, b) => Number(a) - Number(b));
}

/** Reads a cache file. Returns undefined if it is missing or damaged, so it is fetched again. */
function readCache<T>(path: string, schema: z.ZodType<T>): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = schema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function writeCache(path: string, value: unknown): void {
  replaceFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

const issueSchema = z.object({
  title: z.string(),
  body: z.string().nullable(),
  state: z.enum(["open", "closed"]),
  pull_request: z.object({}).optional(),
});
const pullSchema = z.object({ merged_at: z.string().nullable(), merge_commit_sha: z.string().nullable() });
const commentsSchema = z.array(z.object({ body: z.string().nullable() }));

async function fetchThread(gh: GhReader, repo: string, id: string, fetchedAt: string): Promise<ThreadSource> {
  const base = `repos/${repo}`;
  const issue = issueSchema.parse(await gh.get(`${base}/issues/${id}`));
  const comments = commentsSchema.parse(await gh.get(`${base}/issues/${id}/comments?per_page=100`, { paginate: true }));
  const parts: ThreadSource["parts"] = [
    { field: "title", text: issue.title },
    { field: "body", text: issue.body ?? "" },
    ...comments.map(({ body }) => ({ field: "comment" as const, text: body ?? "" })),
  ];
  if (issue.pull_request === undefined) {
    return threadSourceSchema.parse({ kind: "issue", id, repo, fetchedAt, untrusted: true, parts, state: issue.state, mergeCommit: null });
  }
  const pull = pullSchema.parse(await gh.get(`${base}/pulls/${id}`));
  const reviews = commentsSchema.parse(await gh.get(`${base}/pulls/${id}/comments?per_page=100`, { paginate: true }));
  parts.push(...reviews.map(({ body }) => ({ field: "review-comment" as const, text: body ?? "" })));
  const merged = pull.merged_at !== null;
  return threadSourceSchema.parse({
    kind: "pr",
    id,
    repo,
    fetchedAt,
    untrusted: true,
    parts,
    state: merged ? "merged" : issue.state,
    mergeCommit: merged && pull.merge_commit_sha !== null && commitSchema.safeParse(pull.merge_commit_sha).success ? pull.merge_commit_sha : null,
  });
}

export async function collectEvidence(location: FunctionLocation, deps: EvidenceDeps): Promise<Evidence> {
  const run = deps.run ?? runCommand;
  const now = (): string => (deps.now ?? (() => new Date()))().toISOString();
  mkdirSync(join(deps.cacheDir, "commits"), { recursive: true });
  mkdirSync(join(deps.cacheDir, "prs"), { recursive: true });

  const range = `${String(location.startLine)},${String(location.endLine)}:${location.file}`;
  const log = await runChecked(run, "git", ["log", "-s", "--format=%x1e%H%x1f%B", "-L", range, location.commit], { cwd: deps.repo, timeoutMs: 120_000 });
  const commits: CommitSource[] = [];
  for (const record of log.split("\x1e").slice(1)) {
    const split = record.indexOf("\x1f");
    const id = record.slice(0, split).trim();
    if (!commitSchema.safeParse(id).success) continue;
    const path = join(deps.cacheDir, "commits", `${id}.json`);
    let source = readCache(path, commitSourceSchema);
    if (source === undefined) {
      // `git log -L` prints a blank line after each message. The message itself is kept exactly.
      const message = record.slice(split + 1).replace(/\n\n$/, "\n");
      source = commitSourceSchema.parse({ kind: "commit", id, repo: "target", fetchedAt: now(), untrusted: true, parts: [{ field: "message", text: message }] });
      writeCache(path, source);
    }
    commits.push(source);
  }

  const numbers = [...new Set(commits.flatMap((commit) => commit.parts.flatMap(({ text }) => referencedNumbers(text))))].sort((a, b) => Number(a) - Number(b));
  const threads: ThreadSource[] = [];
  const missing: Missing[] = [];
  const unreadable: { id: string; reason: string }[] = [];
  const either = z.union([threadSourceSchema, missingSchema]);
  for (const id of numbers) {
    const path = join(deps.cacheDir, "prs", `${id}.json`);
    const cached = readCache(path, either);
    if (cached !== undefined && cached.repo === deps.upstreamRepo) {
      if (cached.kind === "missing") missing.push(cached);
      else threads.push(cached);
      continue;
    }
    try {
      const thread = await fetchThread(deps.gh, deps.upstreamRepo, id, now());
      writeCache(path, thread);
      threads.push(thread);
    } catch (error) {
      if (error instanceof GhNotFound) {
        const gone = missingSchema.parse({ kind: "missing", id, repo: deps.upstreamRepo, fetchedAt: now(), reason: "GitHub says it does not exist" });
        writeCache(path, gone);
        missing.push(gone);
      } else {
        unreadable.push({ id, reason: error instanceof Error ? error.message.slice(0, 300) : String(error) });
      }
    }
  }
  return { commits, threads, missing, unreadable };
}
