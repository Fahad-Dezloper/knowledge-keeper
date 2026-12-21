/**
 * Adopting an updated head. When the operator brings an open pull request up to date with its base
 * branch (a merge of the base into the keeper branch, by hand or with GitHub's "Update branch"), its head
 * moves past the commit the local checks ran on. The Gatekeeper may judge and merge that new head only
 * if it adds nothing of its own to the item:
 *
 * - from the new head, first parents lead back to the checked commit through merge commits only (one per
 *   update, at most 10),
 * - and each of those merges brings in a commit that is already in the base branch,
 * - and between the checked commit and the new head no file under test/** or docs/why/** changed, so the
 *   tests and the why-note GitHub would merge are exactly the ones the local checks passed.
 *
 * CI and the SonarQube gate still have to pass for the new head itself. Anything else is refused.
 */
import { isAllowedPath } from "../checks/allowed-paths.ts";

export interface CommitReader {
  /** The commit's parents, in order. */
  parents(sha: string): Promise<readonly string[]>;
  /** GitHub's compare of `base...head`: how `head` relates to `base`, and the files that differ. */
  compare(base: string, head: string): Promise<{ readonly status: string; readonly files: readonly string[] }>;
}

const MAX_UPDATES = 10;

/** Why `head` may not stand in for `checked`, or undefined when it may. */
export async function adoptionRefusal(reader: CommitReader, { checked, head, baseBranch }: { readonly checked: string; readonly head: string; readonly baseBranch: string }): Promise<string | undefined> {
  if (head === checked) return undefined;
  let at = head;
  for (let merges = 0; at !== checked; merges += 1) {
    if (merges >= MAX_UPDATES) return `${head} is more than ${String(MAX_UPDATES)} merges away from the checked commit ${checked}`;
    const parents = await reader.parents(at);
    if (parents.length !== 2) return `${at} is not a merge commit (${String(parents.length)} parents), and it lies between the checked commit ${checked} and ${head}`;
    const [first, second] = parents as [string, string];
    const fromBase = await reader.compare(baseBranch, second);
    if (fromBase.status !== "identical" && fromBase.status !== "behind") return `${at} merges ${second}, which is not in ${baseBranch} (${fromBase.status})`;
    at = first;
  }
  const changed = await reader.compare(checked, head);
  const ours = changed.files.filter((path) => isAllowedPath(path) || path.split("/").includes(".."));
  if (ours.length > 0) return `${head} changes the item's own files: ${ours.slice(0, 10).join(", ")}`;
  return undefined;
}
