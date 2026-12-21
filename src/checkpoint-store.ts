import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { z } from "zod";
import { replaceFile } from "./files.ts";
import type { Redact } from "./redact.ts";
import { workflowKeySchema } from "./schemas.ts";

export interface SavedCheckpoint {
  readonly workflowId: string;
  readonly workflowRunId: string;
  readonly checkpoint: AgentWorkflowCheckpoint;
}

const ids = z.array(z.string());
/** The parts of Omega's checkpoint a resume needs. Omega itself checks the rest against the workflow. */
const fileSchema = z.strictObject({
  itemId: workflowKeySchema,
  workflowId: z.string().min(1),
  workflowRunId: z.string().min(1),
  checkpoint: z.looseObject({
    id: z.string(),
    phase: z.enum(["after_superstep", "waiting", "failed", "finished"]),
    superstep: z.int(),
    createdAt: z.string(),
    completedNodeIds: ids,
    scheduledNodeIds: ids,
    matchedEdgeIds: ids,
    nextNodeIds: ids,
    state: z.record(z.string(), z.unknown()),
  }),
});

/** Keeps the latest checkpoint of each work item in `<dir>/<itemId>.json`. */
export class CheckpointStore {
  readonly #dir: string;
  readonly #redact: Redact;

  constructor(dir: string, redact: Redact) {
    this.#dir = dir;
    this.#redact = redact;
    mkdirSync(dir, { recursive: true });
  }

  path(itemId: string): string {
    return join(this.#dir, `${workflowKeySchema.parse(itemId)}.json`);
  }

  save(itemId: string, saved: SavedCheckpoint): void {
    replaceFile(this.path(itemId), JSON.stringify(this.#redact({ itemId, ...saved })));
  }

  /** Undefined if this item has none yet. A temp file left by a killed write is ignored. */
  load(itemId: string, workflowId: string): SavedCheckpoint | undefined {
    const path = this.path(itemId);
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const parsed = fileSchema.safeParse(parseJson(text));
    if (!parsed.success) throw new Error(`Not a saved checkpoint: ${path}`);
    const { data } = parsed;
    if (data.itemId !== itemId || data.workflowId !== workflowId) {
      throw new Error(`Checkpoint ${path} belongs to item ${data.itemId}, workflow ${data.workflowId}`);
    }
    return {
      workflowId: data.workflowId,
      workflowRunId: data.workflowRunId,
      checkpoint: data.checkpoint as unknown as AgentWorkflowCheckpoint,
    };
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
