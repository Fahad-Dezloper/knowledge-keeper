import { existsSync, readFileSync } from "node:fs";

/** The fields of Tirion's `result-json` (schema version 1) that the spikes rely on. */
export interface TirionResult {
  readonly sessionId: string;
  readonly exitCode: number;
  readonly exitClassification: string;
  readonly finalText: string;
  readonly configuredModel: string | undefined;
  readonly effectiveModel: string | undefined;
  readonly sandboxDegraded: boolean | undefined;
  /** Tirion's `error`, as text: a string, or an object's `message`. */
  readonly error: string | undefined;
}

export type TirionResultRead =
  | { readonly kind: "ok"; readonly result: TirionResult }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid"; readonly reason: string };

export function parseTirionResult(text: string): TirionResultRead {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { kind: "invalid", reason: text.trim() === "" ? "empty file" : "not complete JSON" };
  }
  if (typeof data !== "object" || data === null) return { kind: "invalid", reason: "not an object" };
  const fields = data as Record<string, unknown>;
  if (fields["schema_version"] !== 1) return { kind: "invalid", reason: "unknown schema_version" };
  const { session_id: sessionId, exit_code: exitCode, exit_classification: exitClassification } = fields;
  if (typeof sessionId !== "string" || typeof exitCode !== "number" || typeof exitClassification !== "string") {
    return { kind: "invalid", reason: "missing session_id, exit_code or exit_classification" };
  }
  const stringField = (key: string): string | undefined => {
    const value = fields[key];
    return typeof value === "string" ? value : undefined;
  };
  const degraded = fields["sandbox_degraded"];
  const rawError = fields["error"];
  const error =
    typeof rawError === "string"
      ? rawError
      : typeof rawError === "object" && rawError !== null && typeof (rawError as { message?: unknown }).message === "string"
        ? (rawError as { message: string }).message
        : undefined;
  return {
    kind: "ok",
    result: {
      sessionId,
      exitCode,
      exitClassification,
      finalText: stringField("final_text") ?? "",
      configuredModel: stringField("configured_model"),
      effectiveModel: stringField("effective_model"),
      sandboxDegraded: typeof degraded === "boolean" ? degraded : undefined,
      error,
    },
  };
}

export function readTirionResult(path: string): TirionResultRead {
  return existsSync(path) ? parseTirionResult(readFileSync(path, "utf8")) : { kind: "missing" };
}
