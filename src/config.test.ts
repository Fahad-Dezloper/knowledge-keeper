import { expect, it } from "vitest";
import { loadConfig } from "./config.ts";

it("uses our fork's defaults", () => {
  const config = loadConfig({}, "/repo");
  expect(config).toEqual({
    sonar: { hostUrl: "https://sonarcloud.io", organization: "fahad-dezloper", projectKey: "Fahad-Dezloper_node-archiver" },
    targetDir: "/repo/.work/target/node-archiver",
    upstreamRepo: "archiverjs/node-archiver",
    workDir: "/repo/.work",
    fork: { repo: "Fahad-Dezloper/node-archiver", baseBranch: "master" },
    gate: { ciAppearMs: 600_000, ciWaitMs: 1_800_000, sonarWaitMs: 1_800_000, pollMs: 30_000, requiredChecks: ["build (18.x)", "build (20.x)", "sonarcloud"] },
  });
});

it("takes the required CI checks from the environment, and - for none", () => {
  expect(loadConfig({ REQUIRED_CHECKS: " test , lint " }, "/repo").gate.requiredChecks).toEqual(["test", "lint"]);
  expect(loadConfig({ REQUIRED_CHECKS: "-" }, "/repo").gate.requiredChecks).toEqual([]);
  expect(() => loadConfig({ REQUIRED_CHECKS: "a\u0007b" }, "/repo")).toThrow(/REQUIRED_CHECKS/);
});

it("takes the gate's waits from the environment", () => {
  expect(loadConfig({ SONAR_WAIT_MS: "60000", POLL_MS: "5" }, "/repo").gate).toMatchObject({ ciAppearMs: 600_000, ciWaitMs: 1_800_000, sonarWaitMs: 60_000, pollMs: 5 });
});

it("takes the base URL, organization, project and target from the environment", () => {
  const config = loadConfig({ SONAR_HOST_URL: "https://sonar.example.com/", SONAR_ORGANIZATION: "acme", SONAR_PROJECT_KEY: "acme_tool", TARGET_DIR: "/elsewhere", UPSTREAM_REPO: "acme/tool" }, "/repo");
  expect(config.sonar).toEqual({ hostUrl: "https://sonar.example.com", organization: "acme", projectKey: "acme_tool" });
  expect(config.targetDir).toBe("/elsewhere");
  expect(config.upstreamRepo).toBe("acme/tool");
  expect(loadConfig({ SONAR_HOST_URL: "https://sonar.example.com/base///" }, "/repo").sonar.hostUrl).toBe("https://sonar.example.com/base");
});

it.each([
  [{ SONAR_HOST_URL: "not a url" }, /must be a URL/],
  [{ SONAR_HOST_URL: "file:///etc/passwd" }, /https or http/],
  [{ SONAR_HOST_URL: "https://user:secret@sonar.example.com" }, /credentials/],
  [{ SONAR_ORGANIZATION: "a&b=c" }, /SONAR_ORGANIZATION/],
  [{ UPSTREAM_REPO: "../../etc" }, /owner\/name/],
  [{ FORK_REPO: "archiverjs/node-archiver" }, /never the upstream/],
  [{ FORK_REPO: "ArchiverJS/Node-Archiver" }, /never the upstream/],
  [{ FORK_REPO: "archiverjs/anything-else" }, /never the upstream/],
  [{ FORK_REPO: "acme/tool", UPSTREAM_REPO: "acme/tool" }, /never the upstream/],
  [{ FORK_REPO: "no-slash" }, /owner\/name/],
  [{ BASE_BRANCH: "keeper/x" }, /BASE_BRANCH/],
  [{ SONAR_WAIT_MS: "soon" }, /SONAR_WAIT_MS/],
  [{ POLL_MS: "0" }, /POLL_MS/],
])("refuses a bad setting %j", (env, message) => {
  expect(() => loadConfig(env, "/repo")).toThrow(message);
});
