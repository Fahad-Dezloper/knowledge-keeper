/**
 * The only way the crew writes to GitHub. `src/gh.ts` stays read-only; this wrapper allows exactly:
 * a normal push of a `keeper/*` branch to the fork, opening a pull request in the fork into its base branch,
 * reading pull requests and check status in the fork, and merging a pull request in the fork with a merge
 * commit at a given head. Every other call is refused before git or gh starts.
 */
import { z } from "zod";
import { runChecked, runCommand, type RunCommand } from "./command.ts";
import { assertPullInFork, guardTargetClone } from "./target-guard.ts";
import { beforeChar } from "./text.ts";

export class WriteRefused extends Error {
  override readonly name = "WriteRefused";
}

const SHA = "[0-9a-f]{40}";
const SLUG = "[a-z0-9]+(?:-[a-z0-9]+)*";
const NUMBER = String.raw`[1-9]\d{0,6}`;
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, String.raw`\$&`);

export interface WriterTarget {
  /** `owner/name` of the fork. */
  readonly fork: string;
  readonly baseBranch: string;
}

export const forkUrl = (fork: string): string => `https://github.com/${fork}.git`;

/** Throws unless `git <argv>` is a normal push of one commit to a keeper branch of the fork, or a read of one. */
export function assertAllowedGit(argv: readonly string[], { fork }: WriterTarget): void {
  const [verb, url, ref, ...rest] = argv;
  if (rest.length > 0) throw new WriteRefused("git takes exactly a verb, the fork's URL and one ref");
  if (url !== forkUrl(fork)) throw new WriteRefused(`git may only reach ${forkUrl(fork)}, not ${url ?? "nothing"}`);
  if (verb === "push") {
    // No "+", no flags, no deletion (":ref"), one commit to one keeper branch.
    if (ref === undefined || !new RegExp(`^${SHA}:refs/heads/keeper/${SLUG}$`).test(ref)) throw new WriteRefused(`push ref ${ref ?? ""} is not <commit>:refs/heads/keeper/<item>`);
    return;
  }
  if (verb === "ls-remote") {
    if (ref === undefined || !new RegExp(`^refs/heads/keeper/${SLUG}$`).test(ref)) throw new WriteRefused(`ls-remote ref ${ref ?? ""} is not a keeper branch`);
    return;
  }
  throw new WriteRefused(`git ${verb ?? ""} is not allowed`);
}

/** Throws unless `gh <argv>` is one of the allowed REST calls on the fork. */
export function assertAllowedGh(argv: readonly string[], { fork, baseBranch }: WriterTarget): void {
  const [command, hostFlag, host, methodFlag, method, path = "", ...fields] = argv;
  if (command !== "api") throw new WriteRefused(`only "gh api" is allowed, not "gh ${command ?? ""}"`);
  if (hostFlag !== "--hostname" || host !== "github.com") throw new WriteRefused("gh api must name --hostname github.com first");
  if (methodFlag !== "--method") throw new WriteRefused("gh api must name its method");
  const repo = `repos/${escape(fork)}`;
  const owner = escape(fork.split("/")[0] ?? "");
  const pairs = parseFields(fields);
  if (method === "GET") {
    if (fields.length > 0) throw new WriteRefused("a read takes no fields");
    const reads = [
      `^${repo}/pulls\\?state=all&head=${owner}:keeper/${SLUG}&per_page=100$`,
      `^${repo}/pulls/${NUMBER}$`,
      `^${repo}/pulls/${NUMBER}/files\\?per_page=100$`,
      `^${repo}/commits/${SHA}/check-runs\\?per_page=100$`,
      `^${repo}/commits/${SHA}/status$`,
      `^${repo}/check-runs/\\d{1,15}/annotations\\?per_page=50$`,
      `^${repo}/commits/${SHA}$`,
      `^${repo}/compare/(?:${SHA}|${escape(baseBranch)})\\.\\.\\.${SHA}$`,
    ];
    if (!reads.some((pattern) => new RegExp(pattern).test(path))) throw new WriteRefused(`read ${path} is not on the list`);
    return;
  }
  if (method === "POST") {
    if (path !== `repos/${fork}/pulls`) throw new WriteRefused(`POST ${path} is not allowed`);
    expectKeys(pairs, ["title", "body", "head", "base"]);
    if (!new RegExp(`^keeper/${SLUG}$`).test(pairs.get("head") ?? "")) throw new WriteRefused("a pull request must come from a keeper branch");
    if (pairs.get("base") !== baseBranch) throw new WriteRefused(`a pull request must go into ${baseBranch}`);
    return;
  }
  if (method === "PUT") {
    if (!new RegExp(`^${repo}/pulls/${NUMBER}/merge$`).test(path)) throw new WriteRefused(`PUT ${path} is not allowed`);
    expectKeys(pairs, ["merge_method", "sha"]);
    if (pairs.get("merge_method") !== "merge") throw new WriteRefused("only a merge commit is allowed");
    if (!new RegExp(`^${SHA}$`).test(pairs.get("sha") ?? "")) throw new WriteRefused("a merge must name the exact head commit");
    return;
  }
  throw new WriteRefused(`method ${method ?? ""} is not allowed`);
}

/** Only `-f key=value` pairs, which gh sends as plain strings: `-F` could read a file with `@`. */
function parseFields(fields: readonly string[]): Map<string, string> {
  const pairs = new Map<string, string>();
  for (let index = 0; index < fields.length; index += 2) {
    const flag = fields[index];
    const pair = fields[index + 1] ?? "";
    if (flag !== "-f") throw new WriteRefused(`flag ${flag ?? ""} is not allowed`);
    const at = pair.indexOf("=");
    if (at < 1) throw new WriteRefused("a field must be key=value");
    const key = pair.slice(0, at);
    if (pairs.has(key)) throw new WriteRefused(`field ${key} is given twice`);
    pairs.set(key, pair.slice(at + 1));
  }
  return pairs;
}

function expectKeys(pairs: ReadonlyMap<string, string>, keys: readonly string[]): void {
  const byText = (a: string, b: string): number => a.localeCompare(b);
  const given = [...pairs.keys()].sort(byText);
  if (given.join() !== [...keys].sort(byText).join()) throw new WriteRefused(`fields must be exactly ${keys.join(", ")}`);
}

const repoRefSchema = z.object({ full_name: z.string() }).nullable();
export const ghPullSchema = z.object({
  number: z.int().positive(),
  state: z.enum(["open", "closed"]),
  merged_at: z.string().nullable(),
  merge_commit_sha: z.string().nullable(),
  head: z.object({ ref: z.string(), sha: z.string(), repo: repoRefSchema }),
  base: z.object({ ref: z.string(), repo: repoRefSchema }),
});
export type GhPull = z.infer<typeof ghPullSchema>;

const checkRunsSchema = z.object({
  total_count: z.int(),
  check_runs: z.array(
    z.object({
      id: z.int(),
      name: z.string(),
      head_sha: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      app: z.object({ slug: z.string() }).nullable().optional(),
      output: z.object({ title: z.string().nullable().optional(), summary: z.string().nullable().optional() }).optional(),
    }),
  ),
});
export type GhCheckRuns = z.infer<typeof checkRunsSchema>;
const statusSchema = z.object({
  state: z.string(),
  sha: z.string(),
  statuses: z.array(z.object({ context: z.string(), state: z.string(), description: z.string().nullable().optional() })),
});
export type GhStatus = z.infer<typeof statusSchema>;
const commitSchema = z.object({ sha: z.string(), parents: z.array(z.object({ sha: z.string() })) });
const compareSchema = z.object({ status: z.string(), files: z.array(z.object({ filename: z.string(), previous_filename: z.string().optional() })).optional() });
const annotationsSchema = z.array(z.object({ path: z.string(), start_line: z.int().nullable().optional(), message: z.string().nullable().optional() }));

export interface WriterOptions extends WriterTarget {
  /** The target clone. Its remotes are checked before every call. */
  readonly targetDir: string;
  readonly run?: RunCommand;
}

export class GitHubWriter {
  readonly #target: WriterTarget;
  readonly #targetDir: string;
  readonly #run: RunCommand;
  /** Every call that passed the allow-list and started, for the run's report. */
  readonly started: string[] = [];

  constructor({ fork, baseBranch, targetDir, run = runCommand }: WriterOptions) {
    this.#target = { fork, baseBranch };
    this.#targetDir = targetDir;
    this.#run = run;
  }

  async #git(argv: readonly string[]): Promise<string> {
    assertAllowedGit(argv, this.#target);
    await guardTargetClone(this.#targetDir, this.#target.fork, this.#run);
    this.started.push(`git ${argv[0] ?? ""}`);
    return runChecked(this.#run, "git", argv, { cwd: this.#targetDir, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeoutMs: 120_000 });
  }

  async #gh(method: "GET" | "POST" | "PUT", path: string, fields: Readonly<Record<string, string>> = {}): Promise<unknown> {
    const argv = ["api", "--hostname", "github.com", "--method", method, path, ...Object.entries(fields).flatMap(([key, value]) => ["-f", `${key}=${value}`])];
    assertAllowedGh(argv, this.#target);
    if (method !== "GET") await guardTargetClone(this.#targetDir, this.#target.fork, this.#run);
    this.started.push(`gh ${method} ${beforeChar(path, "?")}`);
    const stdout = await runChecked(this.#run, "gh", argv, { env: { ...process.env, GH_PROMPT_DISABLED: "1" }, timeoutMs: 60_000 });
    return JSON.parse(stdout) as unknown;
  }

  #checked(value: unknown): GhPull {
    const pull = ghPullSchema.parse(value);
    assertPullInFork(pull, this.#target.fork, this.#target.baseBranch);
    return pull;
  }

  async remoteHead(branch: string): Promise<string | undefined> {
    const out = await this.#git(["ls-remote", forkUrl(this.#target.fork), `refs/heads/${branch}`]);
    const sha = out.trim().split(/\s+/)[0];
    return sha === undefined || sha === "" ? undefined : sha;
  }

  async push(branch: string, commit: string): Promise<void> {
    await this.#git(["push", forkUrl(this.#target.fork), `${commit}:refs/heads/${branch}`]);
  }

  /** Every pull request from this branch of the fork: open, closed and merged. */
  async pullsFrom(branch: string): Promise<GhPull[]> {
    const owner = this.#target.fork.split("/")[0] ?? "";
    const found = z.array(z.unknown()).parse(await this.#gh("GET", `repos/${this.#target.fork}/pulls?state=all&head=${owner}:${branch}&per_page=100`));
    return found.map((value) => this.#checked(value)).filter((pull) => pull.head.ref === branch);
  }

  async pull(number: number): Promise<GhPull> {
    return this.#checked(await this.#gh("GET", `repos/${this.#target.fork}/pulls/${String(number)}`));
  }

  async pullFiles(number: number): Promise<string[]> {
    const files = z.array(z.object({ filename: z.string(), previous_filename: z.string().optional() })).parse(await this.#gh("GET", `repos/${this.#target.fork}/pulls/${String(number)}/files?per_page=100`));
    // One page holds 100. A pull request this large is not ours to judge file by file.
    if (files.length >= 100) throw new WriteRefused(`Pull request ${String(number)} changes 100 or more files`);
    return files.flatMap(({ filename, previous_filename }) => (previous_filename === undefined ? [filename] : [filename, previous_filename]));
  }

  async createPull(request: { readonly branch: string; readonly title: string; readonly body: string }): Promise<GhPull> {
    return this.#checked(await this.#gh("POST", `repos/${this.#target.fork}/pulls`, { title: request.title, body: request.body, head: request.branch, base: this.#target.baseBranch }));
  }

  /** GitHub refuses with 409 if the head is no longer `sha`. */
  async merge(number: number, sha: string): Promise<{ readonly merged: boolean; readonly sha: string }> {
    const answer = z.object({ merged: z.boolean(), sha: z.string() }).parse(await this.#gh("PUT", `repos/${this.#target.fork}/pulls/${String(number)}/merge`, { merge_method: "merge", sha }));
    return answer;
  }

  async checkRuns(sha: string): Promise<GhCheckRuns> {
    return checkRunsSchema.parse(await this.#gh("GET", `repos/${this.#target.fork}/commits/${sha}/check-runs?per_page=100`));
  }

  async status(sha: string): Promise<GhStatus> {
    return statusSchema.parse(await this.#gh("GET", `repos/${this.#target.fork}/commits/${sha}/status`));
  }

  /** The parents of one commit of the fork, in order. */
  async parents(sha: string): Promise<string[]> {
    const commit = commitSchema.parse(await this.#gh("GET", `repos/${this.#target.fork}/commits/${sha}`));
    if (commit.sha !== sha) throw new Error(`GitHub answered for commit ${commit.sha}, not ${sha}`);
    return commit.parents.map(({ sha: parent }) => parent);
  }

  /** GitHub's compare of `base...head` in the fork: `base` is a commit or the base branch. */
  async compare(base: string, head: string): Promise<{ readonly status: string; readonly files: readonly string[] }> {
    const answer = compareSchema.parse(await this.#gh("GET", `repos/${this.#target.fork}/compare/${base}...${head}`));
    const files = answer.files ?? [];
    // GitHub lists at most 300 files. A longer list cannot be judged file by file.
    if (files.length >= 300) throw new WriteRefused(`${base}...${head} changes 300 or more files`);
    return { status: answer.status, files: files.flatMap(({ filename, previous_filename }) => (previous_filename === undefined ? [filename] : [filename, previous_filename])) };
  }

  async annotations(checkRunId: number): Promise<z.infer<typeof annotationsSchema>> {
    return annotationsSchema.parse(await this.#gh("GET", `repos/${this.#target.fork}/check-runs/${String(checkRunId)}/annotations?per_page=50`));
  }
}
