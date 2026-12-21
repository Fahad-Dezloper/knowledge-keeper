/**
 * npm run evidence -- <item id>
 *
 * Collects the commits and upstream pull requests behind one surveyed function, into .work/cache.
 * Needs a survey of the target's current commit first. Prints counts and ids only, never source text,
 * which is untrusted, and never author names.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runChecked, runCommand } from "./command.ts";
import { loadConfig } from "./config.ts";
import { collectEvidence } from "./evidence/collect.ts";
import { GhReader } from "./gh.ts";
import { itemIdSchema } from "./schemas.ts";
import type { SurveyResult } from "./surveyor/survey.ts";

const itemId = itemIdSchema.safeParse(process.argv[2]).data;
if (itemId === undefined) throw new Error("Usage: npm run evidence -- <item id>, a lower-case slug");
const config = loadConfig();
const commit = (await runChecked(runCommand, "git", ["rev-parse", "HEAD"], { cwd: config.targetDir })).trim();
const result = JSON.parse(readFileSync(join(config.workDir, "survey", `${commit}.json`), "utf8")) as SurveyResult;
const item = result.items.find(({ id }) => id === itemId);
const where = result.locations[itemId];
if (item === undefined || where === undefined) throw new Error(`No item ${itemId} in the survey of ${commit}`);

const gh = new GhReader();
const evidence = await collectEvidence(
  { file: item.file, startLine: where.startLine, endLine: where.endLine, commit },
  { repo: config.targetDir, cacheDir: join(config.workDir, "cache"), upstreamRepo: config.upstreamRepo, gh },
);
console.log(`${itemId}: ${item.functionName} in ${item.file}:${String(where.startLine)}-${String(where.endLine)}`);
console.log(`commits: ${String(evidence.commits.length)}`);
console.log(`from ${config.upstreamRepo}: ${evidence.threads.map(({ kind, id, state }) => `${kind} #${id} (${state})`).join(", ") || "none"}`);
console.log(`missing: ${evidence.missing.map(({ id }) => `#${id}`).join(", ") || "none"}`);
console.log(`unreadable: ${evidence.unreadable.map(({ id, reason }) => `#${id}: ${reason}`).join("; ") || "none"}`);
console.log(`gh calls this run: ${String(gh.calls)}, all GET`);
