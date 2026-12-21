import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TraceEvent } from "@future-agi/omega-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRedactor } from "../redact.ts";
import { JsonlTraceSink, readTrace, workflowTraceEvent } from "./trace-sink.ts";

const event = (id: string, text = "x"): TraceEvent => ({ id, traceId: "t", runId: "r", kind: "tool.started", timestamp: "2026-12-22T00:00:00.000Z", data: { text } });

describe("the JSONL trace sink", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kk-trace-"));
    path = join(dir, "n", "trace.jsonl");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("appends one redacted line per event and never rewrites what is there", () => {
    const sink = new JsonlTraceSink(path, createRedactor(["planted-secret-2"]));
    sink.record(event("1"));
    const first = readFileSync(path, "utf8");
    sink.record(event("2", "token planted-secret-2 sk-abcdefghijklmnopqrstuvwxyz"));
    const both = readFileSync(path, "utf8");
    expect(both.startsWith(first)).toBe(true);
    expect(both).not.toMatch(/planted-secret-2|sk-abc/);
    expect(readTrace(path).map(({ id }) => id)).toEqual(["1", "2"]);
  });

  it("survives a cut-off last line: it is skipped, and the next event starts its own line", () => {
    new JsonlTraceSink(path, createRedactor([])).record(event("1"));
    appendFileSync(path, '{"id":"2","traceId":"t","ru');
    expect(readTrace(path).map(({ id }) => id)).toEqual(["1"]);
    new JsonlTraceSink(path, createRedactor([])).record(event("3"));
    expect(readTrace(path).map(({ id }) => id)).toEqual(["1", "3"]);
  });

  it("keeps a workflow event small: the item, the step and the checkpoint's finished steps", () => {
    const traced = workflowTraceEvent("core-append#retry", {
      kind: "workflow.checkpointed",
      timestamp: "2026-12-22T00:00:00.000Z",
      workflowId: "keeper-item",
      workflowRunId: "run-1",
      traceId: "t-1",
      nodeId: "gate",
      checkpoint: { phase: "after_superstep", completedNodeIds: ["input", "select"], state: { huge: "bag" } } as never,
    });
    expect(traced).toMatchObject({ kind: "workflow.checkpointed", runId: "run-1", data: { workflowKey: "core-append#retry", nodeId: "gate", phase: "after_superstep", completedNodeIds: ["input", "select"] } });
    expect(JSON.stringify(traced)).not.toContain("huge");
  });
});
