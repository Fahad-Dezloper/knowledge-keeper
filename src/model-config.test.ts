import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createModelProviders, loadModelConfig, parseDotEnv } from "./model-config.ts";
import { createRedactor } from "./redact.ts";

const KEY = "sk-ant-test-0123456789abcdefghij";
const dirs: string[] = [];
const dotEnv = (text: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "kk-env-"));
  dirs.push(dir);
  const path = join(dir, ".env");
  writeFileSync(path, text);
  return path;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("parseDotEnv", () => {
  it("reads plain, quoted and exported values and skips comments", () => {
    expect(parseDotEnv("# note\nA=1\nexport B = two \nC=\"three # not a comment\"\nD='4'\nE=5 # comment\nnot a line\n\nF=\n")).toEqual({
      A: "1",
      B: "two",
      C: "three # not a comment",
      D: "4",
      E: "5",
      F: "",
    });
  });

  it("reads names like the shell does, and cuts a comment only after whitespace", () => {
    expect(parseDotEnv("export=1\nexport =2\nexportX=3\n_U9 = a#b\nG= x  #c # d\n9BAD=1\nA B=1\n=nothing\nH=\t\"q\"\n")).toEqual({
      export: "2",
      exportX: "3",
      _U9: "a#b",
      G: "x",
      H: "q",
    });
  });

  it("stays fast on long hostile lines", () => {
    const start = performance.now();
    parseDotEnv(`export ${" ".repeat(100_000)}A`);
    parseDotEnv(`A=${" ".repeat(100_000)}x`);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

describe("loadModelConfig: the operator's Claude Code sign-in by default", () => {
  it("needs no variable and no key, and gives the Skeptic a different model", () => {
    expect(loadModelConfig({ env: {} })).toEqual({ kind: "live", route: "claude-code", historian: "claude-opus-5-5", skeptic: "claude-sonnet-5-5", secrets: [] });
  });

  it("ignores a key in the environment unless the API route is chosen", () => {
    const config = loadModelConfig({ env: { ANTHROPIC_API_KEY: KEY } });
    expect(config).toMatchObject({ kind: "live", route: "claude-code", secrets: [] });
    expect(JSON.stringify(config)).not.toContain(KEY);
  });

  it("takes the models and the binary from config; one model alone is used for both", () => {
    expect(loadModelConfig({ env: { KEEPER_MODEL: "claude-sonnet-5-5" } })).toMatchObject({ historian: "claude-sonnet-5-5", skeptic: "claude-sonnet-5-5" });
    const path = dotEnv("KEEPER_MODEL=claude-opus-5-5\nKEEPER_SKEPTIC_MODEL=claude-haiku-5-5\nKEEPER_CLAUDE_BIN=/opt/claude\n");
    expect(loadModelConfig({ env: {}, dotEnvPath: path })).toEqual({
      kind: "live",
      route: "claude-code",
      historian: "claude-opus-5-5",
      skeptic: "claude-haiku-5-5",
      claudeBin: "/opt/claude",
      secrets: [],
    });
  });

  it("refuses a vendor id or a flag-like name on this route", () => {
    expect(loadModelConfig({ env: { KEEPER_MODEL: "anthropic:claude-sonnet-5-5" } })).toMatchObject({ kind: "invalid", message: expect.stringContaining("KEEPER_MODEL_PROVIDER=api") as string });
    expect(loadModelConfig({ env: { KEEPER_SKEPTIC_MODEL: "--dangerously-skip-permissions" } }).kind).toBe("invalid");
    expect(loadModelConfig({ env: { KEEPER_MODEL_PROVIDER: "carrier-pigeon" } }).kind).toBe("invalid");
  });

  it("builds Claude Code providers registered in Omega's registry, without starting anything", () => {
    const config = loadModelConfig({ env: {} });
    if (config.kind !== "live") throw new Error("expected a live config");
    const providers = createModelProviders(config, { claudePath: "/nonexistent/claude", hostEnv: {} });
    expect([providers.historian.id, providers.skeptic.id]).toEqual(["claude-code:claude-opus-5-5", "claude-code:claude-sonnet-5-5"]);
    expect(providers.registry.get("claude-code:claude-sonnet-5-5")).toBe(providers.skeptic);
    expect(() => createModelProviders(config)).toThrow(/not found/);
  });
});

describe("loadModelConfig: an API key, only when chosen", () => {
  const api = { KEEPER_MODEL_PROVIDER: "api" };

  it("says what is missing when there is no model, without guessing one", () => {
    expect(loadModelConfig({ env: api })).toMatchObject({ kind: "missing", missing: ["KEEPER_MODEL"] });
  });

  it("names the key a model needs when it is not set, and never prints a value", () => {
    const config = loadModelConfig({ env: { ...api, KEEPER_MODEL: "anthropic:claude-sonnet-5-5", OPENAI_API_KEY: KEY } });
    expect(config).toMatchObject({ kind: "missing", missing: ["ANTHROPIC_API_KEY"] });
    expect(JSON.stringify(config)).not.toContain(KEY);
  });

  it("takes the model and key from the environment and keeps only the key the route needs", () => {
    const config = loadModelConfig({ env: { ...api, KEEPER_MODEL: "anthropic:claude-sonnet-5-5", ANTHROPIC_API_KEY: KEY, OTHER: "x" } });
    expect(config).toEqual({
      kind: "live",
      route: "api",
      historian: "anthropic:claude-sonnet-5-5",
      skeptic: "anthropic:claude-sonnet-5-5",
      env: { ANTHROPIC_API_KEY: KEY },
      secrets: [KEY],
    });
  });

  it("reads .env, and the environment wins over it", () => {
    const path = dotEnv(`KEEPER_MODEL_PROVIDER=api\nKEEPER_MODEL=anthropic:claude-sonnet-5-5\nANTHROPIC_API_KEY="${KEY}"\nKEEPER_SKEPTIC_MODEL=anthropic:claude-haiku-5-5\n`);
    expect(loadModelConfig({ env: {}, dotEnvPath: path })).toMatchObject({ kind: "live", route: "api", skeptic: "anthropic:claude-haiku-5-5", env: { ANTHROPIC_API_KEY: KEY } });
    const overridden = loadModelConfig({ env: { KEEPER_SKEPTIC_MODEL: "anthropic:claude-opus-5-5", ANTHROPIC_API_KEY: " " }, dotEnvPath: path });
    expect(overridden).toMatchObject({ kind: "live", skeptic: "anthropic:claude-opus-5-5", env: { ANTHROPIC_API_KEY: KEY } });
  });

  it("asks for both keys when the Skeptic uses another vendor, and refuses an unknown vendor", () => {
    const config = loadModelConfig({ env: { ...api, KEEPER_MODEL: "anthropic:claude-sonnet-5-5", KEEPER_SKEPTIC_MODEL: "openai:gpt-5", ANTHROPIC_API_KEY: KEY } });
    expect(config).toMatchObject({ kind: "missing", missing: [expect.stringContaining("OPENAI_API_KEY")] });
    expect(loadModelConfig({ env: { ...api, KEEPER_MODEL: "no-such-vendor-xyz:model" } }).kind).toBe("invalid");
  });

  it("gives keys to the redactor, and builds providers without a network call", () => {
    const config = loadModelConfig({ env: { ...api, KEEPER_MODEL: "anthropic:claude-sonnet-5-5", ANTHROPIC_API_KEY: KEY } });
    if (config.kind !== "live") throw new Error("expected a live config");
    expect(createRedactor(config.secrets)({ line: `key ${KEY}` })).toEqual({ line: "key [redacted]" });
    const providers = createModelProviders(config);
    expect(providers.historian).toBe(providers.skeptic);
    expect(providers.historian.id).toBe("anthropic:claude-sonnet-5-5");
  });
});
