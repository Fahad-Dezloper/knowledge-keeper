/**
 * Which models the Historian and the Skeptic use, and how they reach them. Read from the environment, then
 * from `.env` (ignored by git).
 *
 * - `claude-code` (the default): the operator's own, unmodified `claude` CLI and its sign-in. No key is read,
 *   and no Claude credential is ever touched: only the binary is started.
 * - `api`: an API key the operator supplies, only when `KEEPER_MODEL_PROVIDER=api` says so. Key values are
 *   handed to the model provider and the redactor only; every message here names variables, never values.
 */
import { existsSync, readFileSync } from "node:fs";
import { describeModelRoute, ProviderRegistry, type ModelProvider } from "@future-agi/omega-core";
import { createLiveModel } from "@future-agi/omega-core/testing";
import { createClaudeCodeProvider, type ClaudeCodeProvider, type Track } from "./crew/claude-code-provider.ts";
import { isSpace } from "./text.ts";

export const PROVIDER_VARIABLE = "KEEPER_MODEL_PROVIDER";
export const MODEL_VARIABLE = "KEEPER_MODEL";
/** Optional. A second model for the Skeptic, so it does not share the Historian's blind spots. */
export const SKEPTIC_MODEL_VARIABLE = "KEEPER_SKEPTIC_MODEL";
export const CLAUDE_BIN_VARIABLE = "KEEPER_CLAUDE_BIN";

/** Claude Code model names. The Skeptic gets a different model by default (SPEC section 2). */
export const CLAUDE_CODE_DEFAULTS = { historian: "claude-opus-5-5", skeptic: "claude-sonnet-5-5" } as const;
export const EXAMPLE_API_MODEL = "anthropic:claude-sonnet-5-5";

export type LiveModelConfig =
  | {
      readonly kind: "live";
      readonly route: "claude-code";
      readonly historian: string;
      readonly skeptic: string;
      /** `KEEPER_CLAUDE_BIN`, when set. Otherwise `claude` is looked up on PATH. */
      readonly claudeBin?: string;
      readonly secrets: readonly string[];
    }
  | {
      readonly kind: "live";
      readonly route: "api";
      readonly historian: string;
      readonly skeptic: string;
      /** Only the variables the chosen routes need. Passed to the model providers, never to Tirion. */
      readonly env: Readonly<Record<string, string>>;
      /** The values in `env`, for the redactor. */
      readonly secrets: readonly string[];
    };

export type ModelConfig =
  | LiveModelConfig
  | { readonly kind: "missing"; readonly missing: readonly string[]; readonly message: string }
  | { readonly kind: "invalid"; readonly message: string };

/** `KEY=value` lines. Blank lines, `#` comments and a leading `export ` are allowed; one pair of quotes is removed. */
const NAME = /^[A-Za-z_]\w*$/;

/** `NAME = value` or `export NAME=value`: the name and the value with its leading whitespace dropped. */
function splitAssignment(line: string): { readonly name: string; readonly rest: string } | undefined {
  const plain = (text: string): { readonly name: string; readonly rest: string } | undefined => {
    const equals = text.indexOf("=");
    if (equals === -1) return undefined;
    const name = text.slice(0, equals).trimEnd();
    return NAME.test(name) ? { name, rest: text.slice(equals + 1).trimStart() } : undefined;
  };
  if (line.startsWith("export") && isSpace(line["export".length])) {
    const exported = plain(line.slice("export".length).trimStart());
    if (exported !== undefined) return exported;
  }
  return plain(line);
}

/** An unquoted value without a trailing ` # comment`. A `#` counts only after whitespace. */
function withoutComment(value: string): string {
  for (let at = 1; at < value.length; at++) {
    if (value[at] === "#" && isSpace(value[at - 1])) return value.slice(0, at).trim();
  }
  return value.trim();
}

export function parseDotEnv(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const assignment = splitAssignment(line);
    if (assignment === undefined) continue;
    const { name, rest } = assignment;
    const quoted = /^(["'])(.*)\1$/.exec(rest);
    values[name] = quoted === null ? withoutComment(rest) : (quoted[2] ?? "");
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

  const route = read(PROVIDER_VARIABLE) ?? "claude-code";
  if (route === "claude-code") {
    const historian = read(MODEL_VARIABLE) ?? CLAUDE_CODE_DEFAULTS.historian;
    const skeptic = read(SKEPTIC_MODEL_VARIABLE) ?? (read(MODEL_VARIABLE) === undefined ? CLAUDE_CODE_DEFAULTS.skeptic : historian);
    for (const model of [historian, skeptic]) {
      if (model.includes(":") || !/^[A-Za-z0-9][A-Za-z0-9._@/-]{0,127}$/.test(model)) {
        return { kind: "invalid", message: `"${model.slice(0, 64)}" is not a Claude Code model name, such as ${CLAUDE_CODE_DEFAULTS.historian}. A <vendor>:<model> id needs ${PROVIDER_VARIABLE}=api.` };
      }
    }
    const claudeBin = read(CLAUDE_BIN_VARIABLE);
    return { kind: "live", route: "claude-code", historian, skeptic, ...(claudeBin === undefined ? {} : { claudeBin }), secrets: [] };
  }
  if (route !== "api") return { kind: "invalid", message: `${PROVIDER_VARIABLE} must be claude-code (the default) or api` };

  const historian = read(MODEL_VARIABLE);
  if (historian === undefined) {
    return {
      kind: "missing",
      missing: [MODEL_VARIABLE],
      message: `${PROVIDER_VARIABLE}=api needs ${MODEL_VARIABLE}, such as ${EXAMPLE_API_MODEL}, and the key its vendor needs, in the environment or .env.`,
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
    return { kind: "missing", missing: unique, message: `No model key: ${unique.join(", ")} must be set in the environment or .env for ${PROVIDER_VARIABLE}=api.` };
  }
  return { kind: "live", route: "api", historian, skeptic, env: picked, secrets: Object.values(picked) };
}

export interface CrewProviders {
  readonly historian: ModelProvider;
  readonly skeptic: ModelProvider;
  /** Both providers, registered under their ids. */
  readonly registry: ProviderRegistry;
}

export interface CreateProvidersOptions {
  /** Required for `claude-code`: the binary to start, found with `findClaude`. */
  readonly claudePath?: string;
  /** The host environment the `claude` child's short list is picked from. */
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  /** Runs each `claude` child under the process registry. */
  readonly track?: Track;
}

/** The providers for a live config. The Skeptic gets its own provider only when it uses another model. */
export function createModelProviders(config: LiveModelConfig, options: CreateProvidersOptions = {}): CrewProviders {
  let make: (model: string) => ModelProvider;
  if (config.route === "claude-code") {
    const claudePath = options.claudePath;
    if (claudePath === undefined) throw new Error("Claude Code was not found");
    make = (model): ClaudeCodeProvider =>
      createClaudeCodeProvider({ model, claudePath, env: options.hostEnv ?? process.env, ...(options.track === undefined ? {} : { track: options.track }) });
  } else {
    const { env } = config;
    make = (model) => createLiveModel(model, { env });
  }
  const historian = make(config.historian);
  const skeptic = config.skeptic === config.historian ? historian : make(config.skeptic);
  const registry = new ProviderRegistry();
  registry.register(historian);
  if (skeptic !== historian) registry.register(skeptic);
  return { historian, skeptic, registry };
}
