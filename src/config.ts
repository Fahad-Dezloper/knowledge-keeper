/** Settings read from the environment, with the defaults for our fork. No token is read here. */
import { resolve } from "node:path";

export interface KeeperConfig {
  readonly sonar: {
    readonly hostUrl: string;
    readonly organization: string;
    readonly projectKey: string;
  };
  /** The clone the crew works in. */
  readonly targetDir: string;
  /** Where commit messages point their `#123` references. Only ever read. */
  readonly upstreamRepo: string;
  /** Scratch space for coverage, caches and survey output. Ignored by git. */
  readonly workDir: string;
}

export const DEFAULTS = {
  SONAR_HOST_URL: "https://sonarcloud.io",
  SONAR_ORGANIZATION: "fahad-dezloper",
  SONAR_PROJECT_KEY: "Fahad-Dezloper_node-archiver",
  TARGET_DIR: ".work/target/node-archiver",
  UPSTREAM_REPO: "archiverjs/node-archiver",
} as const;

const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const KEY = /^[A-Za-z0-9._:-]+$/;

function pick(env: NodeJS.ProcessEnv, name: keyof typeof DEFAULTS): string {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? DEFAULTS[name] : value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): KeeperConfig {
  const hostUrl = pick(env, "SONAR_HOST_URL").replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(hostUrl);
  } catch {
    throw new Error("SONAR_HOST_URL must be a URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("SONAR_HOST_URL must use https or http");
  if (url.username !== "" || url.password !== "") throw new Error("SONAR_HOST_URL must not hold credentials");
  const organization = pick(env, "SONAR_ORGANIZATION");
  const projectKey = pick(env, "SONAR_PROJECT_KEY");
  if (!KEY.test(organization)) throw new Error("SONAR_ORGANIZATION has characters a SonarQube key cannot have");
  if (!KEY.test(projectKey)) throw new Error("SONAR_PROJECT_KEY has characters a SonarQube key cannot have");
  const upstreamRepo = pick(env, "UPSTREAM_REPO");
  if (!REPO.test(upstreamRepo)) throw new Error("UPSTREAM_REPO must look like owner/name");
  return {
    sonar: { hostUrl, organization, projectKey },
    targetDir: resolve(cwd, pick(env, "TARGET_DIR")),
    upstreamRepo,
    workDir: resolve(cwd, ".work"),
  };
}
