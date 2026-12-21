import { runChecked, type RunCommand } from "../command.ts";
import type { Identity } from "./identity.ts";

/** The author of each line of `file` at `commit`, index 0 for line 1. `git blame` applies `.mailmap`. */
export async function blameFile(run: RunCommand, repo: string, commit: string, file: string): Promise<Identity[]> {
  const out = await runChecked(run, "git", ["blame", "--line-porcelain", commit, "--", file], { cwd: repo, timeoutMs: 120_000 });
  const lines: Identity[] = [];
  let name = "";
  let email = "";
  for (const line of out.split("\n")) {
    if (line.startsWith("author ")) name = line.slice("author ".length);
    else if (line.startsWith("author-mail ")) email = line.slice("author-mail ".length).replace(/^<|>$/g, "");
    else if (line.startsWith("\t")) lines.push({ name, email });
  }
  return lines;
}
