/** Settings read from the environment, with the defaults for our fork. No token is read here. */
import { resolve } from "node:path";
import { trimEndChar } from "./text.ts";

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
  /** The only repository the crew ever writes to, and the branch its pull requests go into. */
  readonly fork: { readonly repo: string; readonly baseBranch: string };
  /** How long the Gatekeeper waits, in milliseconds. */
  readonly gate: {
    /** For CI checks to appear on the head commit. None by then is recorded as "no checks", never a pass. */
    readonly ciAppearMs: number;
    /** For the checks that appeared to finish. */
    readonly ciWaitMs: number;
    /** For SonarQube to analyse the head commit. */
    readonly sonarWaitMs: number;
    readonly pollMs: number;
    /** GitHub Actions checks that must have run and passed on the head commit, besides any others that ran. */
    readonly requiredChecks: readonly string[];
  };
}

export const DEFAULTS = {
  SONAR_HOST_URL: "https://sonarcloud.io",
  SONAR_ORGANIZATION: "fahad-dezloper",
  SONAR_PROJECT_KEY: "Fahad-Dezloper_node-archiver",
  TARGET_DIR: ".work/target/node-archiver",
  UPSTREAM_REPO: "archiverjs/node-archiver",
  FORK_REPO: "Fahad-Dezloper/node-archiver",
  BASE_BRANCH: "master",
  CI_APPEAR_MS: "600000",
  CI_WAIT_MS: "1800000",
  SONAR_WAIT_MS: "1800000",
  POLL_MS: "30000",
  REQUIRED_CHECKS: "build (18.x),build (20.x),sonarcloud",
} as const;

/** The upstream project's owner. The crew never writes anywhere under it. */
const UPSTREAM_OWNER = "archiverjs";

const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const KEY = /^[A-Za-z0-9._:-]+$/;

function pick(env: NodeJS.ProcessEnv, name: keyof typeof DEFAULTS): string {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? DEFAULTS[name] : value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): KeeperConfig {
  const hostUrl = trimEndChar(pick(env, "SONAR_HOST_URL"), "/");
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
  const forkRepo = pick(env, "FORK_REPO");
  if (!REPO.test(forkRepo)) throw new Error("FORK_REPO must look like owner/name");
  if (forkRepo.toLowerCase() === upstreamRepo.toLowerCase() || forkRepo.toLowerCase().startsWith(`${UPSTREAM_OWNER}/`)) {
    throw new Error("FORK_REPO must be our fork, never the upstream repository");
  }
  const baseBranch = pick(env, "BASE_BRANCH");
  if (!/^[A-Za-z0-9._-]+$/.test(baseBranch) || baseBranch.startsWith("keeper")) throw new Error("BASE_BRANCH must be a plain branch name");
  return {
    sonar: { hostUrl, organization, projectKey },
    targetDir: resolve(cwd, pick(env, "TARGET_DIR")),
    upstreamRepo,
    workDir: resolve(cwd, ".work"),
    fork: { repo: forkRepo, baseBranch },
    gate: {
      ciAppearMs: duration(env, "CI_APPEAR_MS"),
      ciWaitMs: duration(env, "CI_WAIT_MS"),
      sonarWaitMs: duration(env, "SONAR_WAIT_MS"),
      pollMs: duration(env, "POLL_MS"),
      requiredChecks: checkNames(pick(env, "REQUIRED_CHECKS")),
    },
  };
}

/** A comma-separated list of check names. `-` means none: then every check that runs must pass. */
function checkNames(text: string): string[] {
  const names = text
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "" && name !== "-");
  if (names.some((name) => name.length > 100 || Array.from({ length: name.length }, (_, at) => name.charCodeAt(at)).some((code) => code < 32))) throw new Error("REQUIRED_CHECKS must be a comma-separated list of check names");
  return names;
}

function duration(env: NodeJS.ProcessEnv, name: "CI_APPEAR_MS" | "CI_WAIT_MS" | "SONAR_WAIT_MS" | "POLL_MS"): number {
  const text = pick(env, name);
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a whole number of milliseconds`);
  return value;
}
