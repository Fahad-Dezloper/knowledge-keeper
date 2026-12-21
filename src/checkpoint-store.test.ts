import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CheckpointStore, type SavedCheckpoint } from "./checkpoint-store.ts";
import { createRedactor } from "./redact.ts";

const saved = (superstep: number, state: AgentWorkflowCheckpoint["state"] = {}): SavedCheckpoint => ({
  workflowId: "flow",
  workflowRunId: "run",
  checkpoint: {
    id: `checkpoint-${superstep}`,
    phase: "after_superstep",
    superstep,
    createdAt: "2026-12-21T00:00:00.000Z",
    completedNodeIds: [],
    scheduledNodeIds: [],
    matchedEdgeIds: [],
    nextNodeIds: [],
    graphFingerprint: "kept",
    state,
  },
});

describe("checkpoint store", () => {
  let dir: string;
  let store: CheckpointStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kk-checkpoint-"));
    store = new CheckpointStore(dir, createRedactor(["planted-secret"]));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the latest checkpoint whole and leaves no temp file", () => {
    store.save("core", saved(1));
    store.save("core", saved(2));
    expect(store.load("core", "flow")).toEqual(saved(2));
    expect(readdirSync(dir)).toEqual(["core.json"]);
  });

  it("ignores a half-written temp file and can save over it", () => {
    store.save("core", saved(1));
    writeFileSync(`${store.path("core")}.tmp`, '{"workflowRunId":"ru');
    expect(store.load("core", "flow")?.checkpoint.superstep).toBe(1);
    store.save("core", saved(2));
    expect(store.load("core", "flow")?.checkpoint.superstep).toBe(2);
  });

  it.each(["", "null", "{}", '{"workflowRunId":"run"}', '{"workflowRunId":"run","checkpoint":null}'])("refuses %j", (text) => {
    writeFileSync(store.path("core"), text);
    expect(() => store.load("core", "flow")).toThrow("Not a saved checkpoint");
  });

  it("returns nothing when nothing was saved", () => {
    expect(store.load("core", "flow")).toBeUndefined();
  });

  it("refuses a checkpoint of another item or workflow, and an id that is not a plain name", () => {
    store.save("core", saved(1));
    expect(() => store.load("core", "other")).toThrow("belongs to item core, workflow flow");
    writeFileSync(store.path("zip"), readFileSync(store.path("core")));
    expect(() => store.load("zip", "flow")).toThrow("belongs to item core");
    expect(() => store.load("../core", "flow")).toThrow();
  });

  it("writes no secrets", () => {
    store.save("core", saved(1, { note: "a planted-secret b" }));
    expect(readFileSync(store.path("core"), "utf8")).not.toContain("planted-secret");
  });
});
