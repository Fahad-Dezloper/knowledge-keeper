/**
 * Ranks the functions of the target repository. Every number is measured or left out; a missing
 * factor drops out of the score instead of being guessed.
 *
 * Respect rule: the result names no person. Ownership is a share, and people are opaque ids.
 */
import { runChecked, runCommand, type RunCommand } from "../command.ts";
import { workItemSchema, type WorkItem } from "../schemas.ts";
import { blameFile } from "./blame.ts";
import { lineCoverage, matchesSource, type CoverageMap } from "./coverage.ts";
import { listFunctions } from "./functions.ts";
import { isBot, mergeIdentities, type Identity } from "./identity.ts";
import { trimChar, trimEndChar } from "../text.ts";
import type { SonarData } from "./sonar.ts";

export type Availability = { readonly available: true } | { readonly available: false; readonly reason: string };

export interface SurveyInput {
  readonly repo: string;
  /** Defaults to HEAD. */
  readonly commit?: string;
  /** Folders to survey, relative to the repository. */
  readonly include?: readonly string[];
  /** Line coverage from the target's own tests, run on this same commit, or why there is none. */
  readonly coverage: { readonly available: true; readonly map: CoverageMap } | { readonly available: false; readonly reason: string };
  readonly sonar: SonarData;
  readonly run?: RunCommand;
}

export interface SurveyResult {
  readonly commit: string;
  readonly surveyedAt: string;
  readonly sources: {
    readonly ownership: Availability & { readonly people: number; readonly botLinesLeftOut: number };
    readonly coverage: Availability & { readonly unmatchedFiles: readonly string[] };
    readonly sonar: Availability;
  };
  /** Highest score first. */
  readonly items: readonly WorkItem[];
  /** Where each item's function sits at `commit`, 1-based and inclusive. */
  readonly locations: Readonly<Record<string, { readonly startLine: number; readonly endLine: number }>>;
}

/**
 * `lib/core.js` and `Archiver.append` give `core-append`. A leading underscore marks an internal
 * function, so `Archiver._append` gives `core-internal-append` rather than taking the public name.
 */
export function slugFor(file: string, functionName: string): string {
  const stem = file.split("/").pop()?.replace(/\.[^.]+$/, "") ?? "file";
  const last = functionName.split(".").pop() ?? functionName;
  const member = /^_+[^_]/.test(last) ? `internal-${last.replace(/^_+/, "")}` : last;
  const kebab = (text: string): string =>
    text
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-");
  const parts = [trimChar(kebab(stem), "-"), trimChar(kebab(member), "-")];
  return trimEndChar(parts.filter((part) => part !== "").join("-").slice(0, 52), "-");
}

export async function survey(input: SurveyInput): Promise<SurveyResult> {
  const run = input.run ?? runCommand;
  const git = (...args: string[]): Promise<string> => runChecked(run, "git", args, { cwd: input.repo, timeoutMs: 120_000 });
  const commit = (await git("rev-parse", "--verify", `${input.commit ?? "HEAD"}^{commit}`)).trim();
  const listed = await git("ls-tree", "-r", "--name-only", commit, "--", ...(input.include ?? ["lib"]));
  const files = listed.split("\n").filter((path) => path.endsWith(".js"));

  interface Found {
    file: string;
    name: string;
    startLine: number;
    endLine: number;
    complexity: number;
    coverage: number | undefined;
    lines: Identity[];
  }
  const found: Found[] = [];
  const unmatchedFiles: string[] = [];
  for (const file of files) {
    const source = await git("show", `${commit}:${file}`);
    const entries = input.coverage.available ? input.coverage.map.get(file) : undefined;
    const coverageMatches = matchesSource(entries, source.length);
    if (input.coverage.available && !coverageMatches) unmatchedFiles.push(file);
    const blame = await blameFile(run, input.repo, commit, file);
    for (const fn of listFunctions(source, file)) {
      found.push({
        file,
        name: fn.name,
        startLine: fn.startLine,
        endLine: fn.endLine,
        complexity: fn.complexity,
        coverage: coverageMatches ? lineCoverage(entries, source.length, fn.codeLineStarts) : undefined,
        lines: blame.slice(fn.startLine - 1, fn.endLine),
      });
    }
  }

  const everyone = found.flatMap(({ lines }) => lines);
  const people = mergeIdentities(everyone.filter((identity) => !isBot(identity)));
  const botLinesLeftOut = everyone.filter(isBot).length;
  const sonar = input.sonar;
  const usedIds = new Set<string>();
  const locations: Record<string, { startLine: number; endLine: number }> = {};

  const items = found.map((fn): WorkItem => {
    const counts = new Map<string, number>();
    for (const identity of fn.lines) {
      const person = isBot(identity) ? undefined : people.get(`${identity.name} <${identity.email}>`);
      if (person !== undefined) counts.set(person, (counts.get(person) ?? 0) + 1);
    }
    const human = [...counts.values()].reduce((sum, count) => sum + count, 0);
    const ownershipShare = human === 0 ? undefined : Math.max(...counts.values()) / human;
    const openIssues = sonar.available ? sonar.issues.filter(({ path, line }) => path === fn.file && line >= fn.startLine && line <= fn.endLine).length : undefined;
    const fileComplexity = sonar.available ? sonar.fileComplexity.get(fn.file) : undefined;

    let score = fn.complexity;
    if (ownershipShare !== undefined) score *= ownershipShare;
    if (fn.coverage !== undefined) score *= 1 - fn.coverage;
    if (openIssues !== undefined) score *= 1 + openIssues;

    const base = slugFor(fn.file, fn.name) || "function";
    let id = base;
    for (let n = 2; usedIds.has(id); n += 1) id = `${base}-${String(n)}`;
    usedIds.add(id);
    locations[id] = { startLine: fn.startLine, endLine: fn.endLine };
    return workItemSchema.parse({
      id,
      file: fn.file,
      functionName: fn.name,
      baseCommit: commit,
      score: Math.round(score * 1000) / 1000,
      signals: {
        complexity: fn.complexity,
        ...(ownershipShare === undefined ? {} : { ownershipShare: Math.round(ownershipShare * 1000) / 1000 }),
        ...(fn.coverage === undefined ? {} : { lineCoverage: Math.round(fn.coverage * 1000) / 1000 }),
        ...(openIssues === undefined ? {} : { openIssues }),
        ...(fileComplexity === undefined ? {} : { fileComplexity }),
      },
    });
  });

  return {
    commit,
    surveyedAt: new Date().toISOString(),
    sources: {
      ownership: { available: true, people: new Set(people.values()).size, botLinesLeftOut },
      coverage: input.coverage.available ? { available: true, unmatchedFiles } : { available: false, reason: input.coverage.reason, unmatchedFiles: [] },
      sonar: sonar.available ? { available: true } : { available: false, reason: sonar.reason },
    },
    items: items.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)),
    locations,
  };
}
