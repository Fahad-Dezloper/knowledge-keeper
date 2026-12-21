import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { parseTirionResult, readTirionResult } from "./tirion-result.ts";

const complete = {
  schema_version: 1,
  session_id: "keeper-1",
  exit_code: 0,
  exit_classification: "success",
  final_text: "done",
  configured_model: "model-a",
  effective_model: "model-b",
  sandbox_degraded: true,
};

describe("parseTirionResult", () => {
  it("reads the fields the spikes use", () => {
    expect(parseTirionResult(JSON.stringify(complete))).toEqual({
      kind: "ok",
      result: {
        sessionId: "keeper-1",
        exitCode: 0,
        exitClassification: "success",
        finalText: "done",
        configuredModel: "model-a",
        effectiveModel: "model-b",
        sandboxDegraded: true,
        error: undefined,
      },
    });
  });

  it("reads an error given as text or as an object with a message", () => {
    const read = (error: unknown) => {
      const parsed = parseTirionResult(JSON.stringify({ ...complete, error }));
      return parsed.kind === "ok" ? parsed.result.error : "invalid";
    };
    expect(read("cli: refused")).toBe("cli: refused");
    expect(read({ message: "provider stream failed", next: "retry" })).toBe("provider stream failed");
    expect(read(42)).toBeUndefined();
  });

  it.each([
    ["", "empty file"],
    [JSON.stringify(complete).slice(0, 40), "not complete JSON"],
    ["null", "not an object"],
    [JSON.stringify({ ...complete, schema_version: 2 }), "unknown schema_version"],
    [JSON.stringify({ ...complete, session_id: undefined }), "missing session_id, exit_code or exit_classification"],
  ])("calls %j invalid", (text, reason) => {
    expect(parseTirionResult(text)).toEqual({ kind: "invalid", reason });
  });
});

it("reports a missing file as missing", () => {
  expect(readTirionResult(join(tmpdir(), "kk-no-such-result.json"))).toEqual({ kind: "missing" });
});
