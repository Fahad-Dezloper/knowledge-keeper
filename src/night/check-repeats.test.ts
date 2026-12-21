import { describe, expect, it } from "vitest";
import { findRepeats, type RepeatInput } from "./check-repeats.ts";

const lines = (...values: unknown[]): string => `${values.map((value) => JSON.stringify(value)).join("\n")}\n`;
const A = "a".repeat(40);
const RESUMED = "2026-12-22T00:00:01.000Z RESUME write fake-1 RESUME skipped finished steps select, investigate, verify for fake-1\n";
const checkpoint = (key: string, completed: string[]) => ({ kind: "workflow.checkpointed", data: { workflowKey: key, phase: "after_superstep", completedNodeIds: completed } });
const started = (key: string, nodeId: string) => ({ kind: "workflow.step.started", data: { workflowKey: key, nodeId } });

const good: RepeatInput = {
  ledger: lines(
    { type: "intent", id: "fake-1/write/1" },
    { type: "done", id: "fake-1/write/1" },
    { type: "intent", id: `fake-1/push/${A}` },
    { type: "done", id: `fake-1/push/${A}` },
    { type: "night", event: "crash" },
  ),
  calls: lines({ kind: "push", branch: "keeper/fake-1", commit: A }, { kind: "open-pr", branch: "keeper/fake-1" }, { kind: "merge", number: 1 }, { kind: "push", branch: "keeper/fake-2", commit: A }),
  // The write step was killed before its checkpoint, so starting it again is the expected repeat.
  trace: lines(started("fake-1", "verify"), checkpoint("fake-1", ["input", "select", "investigate", "verify"]), started("fake-1", "write"), started("fake-1", "write"), { kind: "tool.started", data: {} }),
  log: RESUMED,
};

describe("check-repeats", () => {
  it("passes a night that resumed without repeating anything", () => {
    expect(findRepeats(good)).toEqual([]);
  });

  it("fails on a second intent or a second done for one action", () => {
    expect(findRepeats({ ...good, ledger: good.ledger + lines({ type: "intent", id: "fake-1/write/1" }) })).toEqual(["ledger: 2 intent records for fake-1/write/1"]);
    expect(findRepeats({ ...good, ledger: good.ledger + lines({ type: "done", id: `fake-1/push/${A}` }) })).toEqual([`ledger: 2 done records for fake-1/push/${A}`]);
  });

  it("fails on a push, pull request or merge that happened twice", () => {
    const calls = good.calls + lines({ kind: "push", branch: "keeper/fake-1", commit: A }, { kind: "open-pr", branch: "keeper/fake-1" }, { kind: "merge", number: 1 });
    expect(findRepeats({ ...good, calls })).toEqual([`fake GitHub: push keeper/fake-1 ${A} happened 2 times`, "fake GitHub: open-pr keeper/fake-1 happened 2 times", "fake GitHub: merge #1 happened 2 times"]);
  });

  it("fails on a finished step started again after its checkpoint, but not on a retry's own key", () => {
    const again = good.trace + lines(started("fake-1", "investigate"));
    expect(findRepeats({ ...good, trace: again })).toEqual(["trace: step investigate of fake-1 started again after its checkpoint"]);
    expect(findRepeats({ ...good, trace: good.trace + lines(started("fake-1#retry", "investigate")) })).toEqual([]);
    const failed = good.trace + lines({ kind: "workflow.checkpointed", data: { workflowKey: "fake-2", phase: "failed", completedNodeIds: ["write"] } }, started("fake-2", "write"));
    expect(findRepeats({ ...good, trace: failed })).toEqual([]);
  });

  it("fails when night.log has no RESUME skipped finished steps line, and survives cut lines", () => {
    expect(findRepeats({ ...good, log: "2026-12-22T00:00:00.000Z START - - night started\n" })).toEqual(["night.log: no RESUME skipped finished steps line"]);
    expect(findRepeats({ ...good, ledger: `${good.ledger}{"type":"intent","id":"fa`, trace: `${good.trace}{"kind":"workflow.st` })).toEqual([]);
  });
});
