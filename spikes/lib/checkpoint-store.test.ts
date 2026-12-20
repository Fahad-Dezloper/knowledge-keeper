import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkpointPath, loadCheckpoint, saveCheckpoint } from "./checkpoint-store.ts";

// The store never looks inside a checkpoint, so a stand-in with one field is enough here.
const checkpoint = (superstep: number): AgentWorkflowCheckpoint => ({ superstep }) as unknown as AgentWorkflowCheckpoint;

describe("checkpoint store", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kk-checkpoint-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the latest checkpoint and leaves no temp file", () => {
    saveCheckpoint(dir, { workflowRunId: "run", checkpoint: checkpoint(1) });
    saveCheckpoint(dir, { workflowRunId: "run", checkpoint: checkpoint(2) });
    expect(loadCheckpoint(dir)).toEqual({ workflowRunId: "run", checkpoint: { superstep: 2 } });
    expect(readdirSync(dir)).toEqual(["checkpoint.json"]);
  });

  it("ignores a half-written temp file and can save over it", () => {
    saveCheckpoint(dir, { workflowRunId: "run", checkpoint: checkpoint(1) });
    writeFileSync(`${checkpointPath(dir)}.tmp`, '{"workflowRunId":"ru');
    expect(loadCheckpoint(dir).checkpoint.superstep).toBe(1);
    saveCheckpoint(dir, { workflowRunId: "run", checkpoint: checkpoint(2) });
    expect(loadCheckpoint(dir).checkpoint.superstep).toBe(2);
  });

  it.each(["null", "{}", '{"workflowRunId":"run"}', '{"workflowRunId":"run","checkpoint":null}'])(
    "refuses %s",
    (text) => {
      writeFileSync(checkpointPath(dir), text);
      expect(() => loadCheckpoint(dir)).toThrow("Not a saved checkpoint");
    },
  );

  it("throws when nothing was saved", () => {
    expect(() => loadCheckpoint(dir)).toThrow("ENOENT");
  });
});
