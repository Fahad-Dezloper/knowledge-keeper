/**
 * trace.jsonl: Omega's trace events and the item workflows' events, one redacted JSON line each, appended
 * and flushed one by one. Omega's own FileTraceSink keeps one JSON array and rewrites it, which a kill can
 * leave broken; a line that a kill cuts here is skipped on reading and the next line starts on its own.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentWorkflowStreamEvent, TraceEvent, TraceSink } from "@future-agi/omega-core";
import type { Redact } from "../redact.ts";

export class JsonlTraceSink implements TraceSink {
  readonly path: string;
  readonly #redact: Redact;

  constructor(path: string, redact: Redact) {
    this.path = path;
    this.#redact = redact;
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8");
      if (text !== "" && !text.endsWith("\n")) this.#append("\n");
    }
  }

  #append(text: string): void {
    const fd = openSync(this.path, "a", 0o600);
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  record(event: TraceEvent): void {
    this.#append(`${JSON.stringify(this.#redact(event))}\n`);
  }
}

/** Every whole line of a trace file. A line a kill cut short is left out. */
export function readTrace(path: string): TraceEvent[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .flatMap((line) => {
      if (line.trim() === "") return [];
      try {
        return [JSON.parse(line) as TraceEvent];
      } catch {
        return [];
      }
    });
}

let sequence = 0;

/** A workflow event as a trace event, kept small: which item, which step, and which steps the checkpoint holds. */
export function workflowTraceEvent(workflowKey: string, event: AgentWorkflowStreamEvent): TraceEvent {
  sequence += 1;
  return {
    id: `${event.workflowRunId}:${String(sequence)}`,
    traceId: event.traceId,
    runId: event.workflowRunId,
    // Omega's workflow events use a few kinds its trace type does not list; the file only needs the name.
    kind: event.kind as TraceEvent["kind"],
    timestamp: event.timestamp,
    data: {
      workflowKey,
      ...(event.nodeId === undefined ? {} : { nodeId: event.nodeId }),
      ...(event.error === undefined ? {} : { error: event.error.slice(0, 500) }),
      ...(event.checkpoint === undefined ? {} : { phase: event.checkpoint.phase, completedNodeIds: [...event.checkpoint.completedNodeIds] }),
    },
  };
}
