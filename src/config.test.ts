import { expect, it } from "vitest";
import { loadConfig } from "./config.ts";

it("uses our fork's defaults", () => {
  const config = loadConfig({}, "/repo");
  expect(config).toEqual({
    sonar: { hostUrl: "https://sonarcloud.io", organization: "fahad-dezloper", projectKey: "Fahad-Dezloper_node-archiver" },
    targetDir: "/repo/.work/target/node-archiver",
    upstreamRepo: "archiverjs/node-archiver",
    workDir: "/repo/.work",
  });
});

it("takes the base URL, organization, project and target from the environment", () => {
  const config = loadConfig({ SONAR_HOST_URL: "https://sonar.example.com/", SONAR_ORGANIZATION: "acme", SONAR_PROJECT_KEY: "acme_tool", TARGET_DIR: "/elsewhere", UPSTREAM_REPO: "acme/tool" }, "/repo");
  expect(config.sonar).toEqual({ hostUrl: "https://sonar.example.com", organization: "acme", projectKey: "acme_tool" });
  expect(config.targetDir).toBe("/elsewhere");
  expect(config.upstreamRepo).toBe("acme/tool");
});

it.each([
  [{ SONAR_HOST_URL: "not a url" }, /must be a URL/],
  [{ SONAR_HOST_URL: "file:///etc/passwd" }, /https or http/],
  [{ SONAR_HOST_URL: "https://user:secret@sonar.example.com" }, /credentials/],
  [{ SONAR_ORGANIZATION: "a&b=c" }, /SONAR_ORGANIZATION/],
  [{ UPSTREAM_REPO: "../../etc" }, /owner\/name/],
])("refuses a bad setting %j", (env, message) => {
  expect(() => loadConfig(env, "/repo")).toThrow(message);
});
