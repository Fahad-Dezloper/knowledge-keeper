/**
 * The only way this code talks to GitHub: `gh api --method GET` on a fixed list of read paths.
 * Anything else is refused before `gh` starts, so a bug or a crafted id cannot write.
 */
import { runChecked, runCommand, type RunCommand } from "./command.ts";

const REPO = String.raw`[A-Za-z0-9-]+/[A-Za-z0-9._-]+`;
const NUMBER = String.raw`[1-9]\d{0,6}`;
const READ_PATHS = [
  new RegExp(`^repos/${REPO}/issues/${NUMBER}$`),
  new RegExp(`^repos/${REPO}/pulls/${NUMBER}$`),
  new RegExp(`^repos/${REPO}/issues/${NUMBER}/comments\\?per_page=100$`),
  new RegExp(`^repos/${REPO}/pulls/${NUMBER}/comments\\?per_page=100$`),
];
/** `--paginate --slurp` turn every page into one JSON array. No other flag is allowed. */
const ALLOWED_FLAGS = new Set(["--paginate", "--slurp"]);

export class GhRefused extends Error {}

/** Throws unless `argv` is `api --method GET <allowed path>` with only the allowed flags. */
export function assertReadOnlyGh(argv: readonly string[]): void {
  const [command, method, verb, ...rest] = argv;
  if (command !== "api") throw new GhRefused(`only "gh api" is allowed, not "gh ${command ?? ""}"`);
  if (method !== "--method" || verb !== "GET") throw new GhRefused("only --method GET is allowed, and it must come first");
  const paths = rest.filter((arg) => !arg.startsWith("-"));
  const flags = rest.filter((arg) => arg.startsWith("-"));
  for (const flag of flags) {
    if (!ALLOWED_FLAGS.has(flag)) throw new GhRefused(`flag ${flag} is not allowed`);
  }
  if (paths.length !== 1) throw new GhRefused("exactly one API path is allowed");
  const [path = ""] = paths;
  if (!READ_PATHS.some((pattern) => pattern.test(path))) throw new GhRefused(`path ${path} is not on the read list`);
}

/** gh reports a missing object as `HTTP 404` on stderr. */
export class GhNotFound extends Error {}

export class GhReader {
  readonly #run: RunCommand;
  calls = 0;

  constructor(run: RunCommand = runCommand) {
    this.#run = run;
  }

  async get(path: string, { paginate = false } = {}): Promise<unknown> {
    const argv = ["api", "--method", "GET", ...(paginate ? ["--paginate", "--slurp"] : []), path];
    assertReadOnlyGh(argv);
    this.calls += 1;
    let stdout: string;
    try {
      // GH_PROMPT_DISABLED keeps gh from ever waiting on a question.
      stdout = await runChecked(this.#run, "gh", argv, { env: { ...process.env, GH_PROMPT_DISABLED: "1" }, timeoutMs: 60_000 });
    } catch (error) {
      if (error instanceof Error && /HTTP 404/.test(error.message)) throw new GhNotFound(`${path} was not found`);
      throw error;
    }
    const parsed: unknown = JSON.parse(stdout);
    // --slurp wraps each page's array in an outer array.
    return paginate && Array.isArray(parsed) ? (parsed as unknown[]).flat() : parsed;
  }
}
