/**
 * Which models the Historian and the Skeptic use, and their keys. Read from the environment, then from
 * `.env` (ignored by git). Key values are only ever handed to the model provider and to the redactor:
 * every message this module produces names variables, never their values.
 */
import { existsSync, readFileSync } from "node:fs";
import { describeModelRoute, type ModelProvider } from "@future-agi/omega-core";
import { createLiveModel } from "@future-agi/omega-core/testing";

export const MODEL_VARIABLE = "KEEPER_MODEL";
/** Optional. A second model for the Skeptic, so it does not share the Historian's blind spots. */
export const SKEPTIC_MODEL_VARIABLE = "KEEPER_SKEPTIC_MODEL";
export const EXAMPLE_MODEL = "anthropic:claude-sonnet-5-5";

export type ModelConfig =
  | {
      readonly kind: "live";
      readonly historian: string;
      readonly skeptic: string;
      /** Only the variables the chosen routes need. Passed to the model providers, never to Tirion. */
      readonly env: Readonly<Record<string, string>>;
      /** The values in `env`, for the redactor. */
      readonly secrets: readonly string[];
    }
  | { readonly kind: "missing"; readonly missing: readonly string[]; readonly message: string }
  | { readonly kind: "invalid"; readonly message: string };

/** `KEY=value` lines. Blank lines, `#` comments and a leading `export ` are allowed; one pair of quotes is removed. */
export function parseDotEnv(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (match === null) continue;
    const [, name = "", rest = ""] = match;
    const quoted = /^(["'])(.*)\1$/.exec(rest);
    values[name] = quoted === null ? rest.replace(/\s+#.*$/, "").trim() : (quoted[2] ?? "");
  }
  return values;
}

export interface LoadModelConfigOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Read when it exists. A variable set in `env` wins over the same one here. */
  readonly dotEnvPath?: string;
}

export function loadModelConfig({ env = process.env, dotEnvPath }: LoadModelConfigOptions = {}): ModelConfig {
  const fromFile = dotEnvPath !== undefined && existsSync(dotEnvPath) ? parseDotEnv(readFileSync(dotEnvPath, "utf8")) : {};
  const read = (name: string): string | undefined => {
    const value = env[name]?.trim();
    if (value !== undefined && value !== "") return value;
    const saved = fromFile[name]?.trim();
    return saved === undefined || saved === "" ? undefined : saved;
  };

  const historian = read(MODEL_VARIABLE);
  if (historian === undefined) {
    return {
      kind: "missing",
      missing: [MODEL_VARIABLE],
      message: `No model is set: set ${MODEL_VARIABLE} (for example ${EXAMPLE_MODEL}) and its API key, such as ANTHROPIC_API_KEY, in the environment or .env.`,
    };
  }
  const skeptic = read(SKEPTIC_MODEL_VARIABLE) ?? historian;

  const picked: Record<string, string> = {};
  const missing: string[] = [];
  for (const spec of new Set([historian, skeptic])) {
    let groups: readonly (readonly string[])[];
    try {
      // The vendor's own route, decided from the spec alone: no other variable of this process can redirect it.
      groups = describeModelRoute(spec, { env: {}, oneKey: false }).requiredEnv;
    } catch (error) {
      return { kind: "invalid", message: `The model "${spec}" cannot be used: ${error instanceof Error ? error.message.split("\n")[0] ?? "" : "unknown model"}` };
    }
    for (const group of groups) {
      const name = group.find((candidate) => read(candidate) !== undefined);
      if (name === undefined) missing.push(group.join(" or "));
      else picked[name] = read(name) ?? "";
    }
  }
  if (missing.length > 0) {
    const unique = [...new Set(missing)];
    return { kind: "missing", missing: unique, message: `No model key: ${unique.join(", ")} must be set in the environment or .env for ${MODEL_VARIABLE}.` };
  }
  return { kind: "live", historian, skeptic, env: picked, secrets: Object.values(picked) };
}

/** The providers for a live config. The Skeptic gets its own provider only when it uses another model. */
export function createModelProviders(config: Extract<ModelConfig, { kind: "live" }>): { readonly historian: ModelProvider; readonly skeptic: ModelProvider } {
  const historian = createLiveModel(config.historian, { env: config.env });
  const skeptic = config.skeptic === config.historian ? historian : createLiveModel(config.skeptic, { env: config.env });
  return { historian, skeptic };
}
