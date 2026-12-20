import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";

export interface SavedCheckpoint {
  readonly workflowRunId: string;
  readonly checkpoint: AgentWorkflowCheckpoint;
}

export const checkpointPath = (dir: string): string => join(dir, "checkpoint.json");

/**
 * Writes to a temp file, flushes it, then renames it over the old checkpoint. A kill at any point
 * leaves either the old checkpoint or the new one, never half of one.
 */
export function saveCheckpoint(dir: string, saved: SavedCheckpoint): void {
  const target = checkpointPath(dir);
  const temp = `${target}.tmp`;
  const fd = openSync(temp, "w");
  try {
    writeSync(fd, JSON.stringify(saved));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, target);
}

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/** Reads the last complete checkpoint. A leftover temp file from a killed write is ignored. */
export function loadCheckpoint(dir: string): SavedCheckpoint {
  const parsed = JSON.parse(readFileSync(checkpointPath(dir), "utf8")) as Partial<SavedCheckpoint> | null;
  if (typeof parsed?.workflowRunId !== "string" || !isObject(parsed.checkpoint)) {
    throw new Error(`Not a saved checkpoint: ${checkpointPath(dir)}`);
  }
  return { workflowRunId: parsed.workflowRunId, checkpoint: parsed.checkpoint };
}
