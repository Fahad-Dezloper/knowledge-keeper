/**
 * After a kill and a resume: proves nothing ran twice.
 *
 *   node src/night/check-repeats.ts <runsDir> <night> [world]
 *
 * Fails, exit 1, on any of: an action id with more than one intent or more than one done in the ledger; a
 * push, pull request or merge in the fake call log more than once for the same id; a finished step started
 * again after its checkpoint, from trace.jsonl; no `RESUME skipped finished steps` line in night.log.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { confineRunsDir } from "../safe-path.ts";
import { itemIdSchema } from "../schemas.ts";

export interface RepeatInput {
  readonly ledger: string;
  readonly calls: string;
  readonly trace: string;
  readonly log: string;
}

const jsonLines = (text: string): Record<string, unknown>[] =>
  text.split("\n").flatMap((line) => {
    try {
      const value = JSON.parse(line) as unknown;
      return typeof value === "object" && value !== null ? [value as Record<string, unknown>] : [];
    } catch {
      return [];
    }
  });

const countBy = (values: readonly string[]): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
};

export function findRepeats({ ledger, calls, trace, log }: RepeatInput): string[] {
  const problems: string[] = [];
  const records = jsonLines(ledger);
  for (const type of ["intent", "done"] as const) {
    const ids = records.filter((record) => record["type"] === type && typeof record["id"] === "string").map((record) => record["id"] as string);
    for (const [id, count] of countBy(ids)) if (count > 1) problems.push(`ledger: ${String(count)} ${type} records for ${id}`);
  }

  const callIds = jsonLines(calls).flatMap((call) => {
    if (call["kind"] === "push") return [`push ${String(call["branch"])} ${String(call["commit"])}`];
    if (call["kind"] === "open-pr") return [`open-pr ${String(call["branch"])}`];
    if (call["kind"] === "merge") return [`merge #${String(call["number"])}`];
    return [];
  });
  for (const [id, count] of countBy(callIds)) if (count > 1) problems.push(`fake GitHub: ${id} happened ${String(count)} times`);

  const checkpointed = new Map<string, Set<string>>();
  for (const event of jsonLines(trace)) {
    const data = event["data"] as { workflowKey?: unknown; nodeId?: unknown; phase?: unknown; completedNodeIds?: unknown } | undefined;
    if (data === undefined || typeof data.workflowKey !== "string") continue;
    const done = checkpointed.get(data.workflowKey) ?? new Set<string>();
    checkpointed.set(data.workflowKey, done);
    if (event["kind"] === "workflow.checkpointed" && data.phase !== "failed" && Array.isArray(data.completedNodeIds)) {
      for (const node of data.completedNodeIds) if (typeof node === "string") done.add(node);
    }
    if (event["kind"] === "workflow.step.started" && typeof data.nodeId === "string" && done.has(data.nodeId)) {
      problems.push(`trace: step ${data.nodeId} of ${data.workflowKey} started again after its checkpoint`);
    }
  }

  if (!log.split("\n").some((line) => line.includes("RESUME skipped finished steps"))) problems.push("night.log: no RESUME skipped finished steps line");
  return problems;
}

if (process.argv[1] !== undefined && import.meta.filename === process.argv[1]) {
  const [runsArg, nightArg, worldArg] = process.argv.slice(2);
  const night = itemIdSchema.safeParse(nightArg).data;
  if (runsArg === undefined || night === undefined) {
    console.error("Usage: node src/night/check-repeats.ts <runsDir> <night> [world]. The night is a lower-case slug.");
    process.exit(1);
  }
  const runsDir = confineRunsDir(runsArg);
  const world = confineRunsDir(worldArg ?? join(runsDir, "fake-world"));
  const read = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "");
  const nightDir = join(runsDir, night);
  const problems = findRepeats({
    ledger: read(join(nightDir, "ledger.jsonl")),
    calls: read(join(world, "calls.jsonl")),
    trace: read(join(nightDir, "trace.jsonl")),
    log: read(join(nightDir, "night.log")),
  });
  if (problems.length > 0) {
    for (const problem of problems) console.error(`REPEAT ${problem}`);
    process.exit(1);
  }
  console.log("check-repeats: no action, outside call or finished step ran twice; the resume was logged");
}
