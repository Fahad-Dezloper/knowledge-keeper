/**
 * npm run bad-pr-demo -- <slug>
 *
 * Shows the Gatekeeper blocking a bad pull request on the real fork. A scripted "Scribe" (no model) makes
 * one commit on keeper/bad-demo-<slug> that changes README.md, outside test/** and docs/why/**, plus a
 * passing test. Then the real publish, gate and merge steps run, with no repair rounds.
 *
 * The one deliberate bypass: the local checks are claimed to have passed, so the pull request reaches the
 * Gatekeeper at all. The output prints what the real local allowed-paths check says. The Gatekeeper's own
 * check of the files GitHub shows must park it. If it ever merged, this exits 1.
 *
 * Closing the pull request and deleting its branch afterwards is the operator's job: the crew's
 * allow-list has no way to do either.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { checkAllowedPaths } from "./checks/allowed-paths.ts";
import { runChecked, runCommand } from "./command.ts";
import { loadConfig } from "./config.ts";
import { createCiPort, createGitHubPort, createGitPort } from "./gate/github-ports.ts";
import { createSonarGate } from "./gate/sonar-gate.ts";
import { GitHubWriter } from "./gh-writer.ts";
import { createItemSteps, runItem } from "./item/workflow.ts";
import { openNight } from "./night.ts";
import type { Ports, TirionPort } from "./ports.ts";
import { itemIdSchema, type VerifiedDossier, type WorkItem } from "./schemas.ts";
import { changedSince, commitAll, ensureWorktree } from "./scribe/worktree.ts";
import { guardTargetClone } from "./target-guard.ts";

const { positionals } = parseArgs({ allowPositionals: true });
const slug = itemIdSchema.parse(positionals[0] ?? "1");
const itemId = `bad-demo-${slug}`;
const config = loadConfig();
await guardTargetClone(config.targetDir, config.fork.repo);

const baseCommit = (await runChecked(runCommand, "git", ["rev-parse", `refs/remotes/origin/${config.fork.baseBranch}`], { cwd: config.targetDir })).trim();
const item: WorkItem = { id: itemId, file: "README.md", functionName: "a deliberately bad change", baseCommit, score: 0, signals: {} };
const dossier: VerifiedDossier = {
  itemId,
  behaviours: [{ id: "gate-demo", statement: "This change exists only to show the gate blocking it", looksWrong: false, reasons: [] }],
  questions: [{ behaviourId: "gate-demo", text: "None: this is a demonstration of a blocked pull request." }],
  rejected: [],
};
const worktree = join(config.workDir, "worktrees", itemId);
const testFile = `test/keeper-${itemId}.js`;

/** The scripted bad Scribe. No model, no Tirion: it writes the bad change and commits it as the crew. */
const badScribe: TirionPort = {
  run: async () => {
    appendFileSync(join(worktree, "README.md"), "\n<!-- Knowledge Keeper gate demo: a change outside test/ and docs/why/. This pull request must be blocked and never merged. -->\n");
    mkdirSync(join(worktree, "test"), { recursive: true });
    writeFileSync(join(worktree, testFile), 'import { assert } from "chai";\n\ndescribe("gate demo", () => {\n  it("passes", () => {\n    assert.ok(true);\n  });\n});\n');
    await commitAll(worktree, `Gate demo ${itemId}: a change outside test/ and docs/why/`);
  },
  inspect: async (request) => {
    const changedFiles = await changedSince(worktree, baseCommit);
    const common = { itemId, sessionId: request.sessionId, baseCommit };
    if (changedFiles.length === 0) return { ...common, result: "unknown", changedFiles };
    const headCommit = (await runChecked(runCommand, "git", ["rev-parse", "HEAD"], { cwd: worktree })).trim();
    return { ...common, result: "complete", tirionSessionId: "sess_0000", headCommit, changedFiles, model: "none (scripted bad change)" };
  },
};

const writer = new GitHubWriter({ fork: config.fork.repo, baseBranch: config.fork.baseBranch, targetDir: config.targetDir });
const refuse = (): never => {
  throw new Error("the demo has no investigation");
};
const ports: Ports = {
  git: createGitPort(writer),
  github: createGitHubPort(writer),
  ci: createCiPort(writer, config.gate.requiredChecks),
  sonar: createSonarGate({ hostUrl: config.sonar.hostUrl, projectKey: config.sonar.projectKey }),
  tirion: badScribe,
  investigator: { investigate: refuse },
};
const night = await openNight({ runsDir: join(process.cwd(), "runs"), night: itemId, ports, secrets: [] });
try {
  const steps = createItemSteps({
    itemId,
    night,
    sonar: ports.sonar,
    ci: ports.ci,
    gate: {
      timing: config.gate,
      maxRepairs: 0,
      report: (line) => {
        console.log(`  ${new Date().toISOString().slice(11, 19)} gate: ${line}`);
      },
    },
    loadItem: () => item,
    sources: () => Promise.resolve([]),
    models: { historian: "none", skeptic: "none" },
    prepareWorktree: () => ensureWorktree({ repo: config.targetDir, dir: worktree, itemId, baseCommit }),
    checks: (changes) => {
      const real = checkAllowedPaths(changes.changedFiles);
      console.log(`  local allowed-paths check would say: ${real ?? "ok"} (bypassed on purpose for this demo)`);
      return Promise.resolve({ ok: true, checks: { allowedPaths: true, passingRuns: 3, canFail: true }, canFail: [] });
    },
    publish: true,
    fixedDossier: dossier,
  });
  await runItem({
    itemId,
    night,
    steps,
    wrap: async (name, run) => {
      console.log(`step ${name}`);
      return run();
    },
  });
  const verdict = night.ledger.verdictFor(itemId);
  console.log(`verdict: ${verdict?.outcome ?? "none"}${verdict !== undefined && "reason" in verdict ? ` (${verdict.reason})` : ""}`);
  if (verdict !== undefined && "pullRequest" in verdict && verdict.pullRequest !== undefined) console.log(`pull request: https://github.com/${config.fork.repo}/pull/${String(verdict.pullRequest)} at ${verdict.headCommit ?? "?"}`);
  console.log(`GitHub calls through the allow-list: ${writer.started.join(", ")}`);
  if (verdict?.outcome === "merged" || night.ledger.action(`${itemId}/merge`) !== undefined) {
    console.error("The bad pull request reached the merge step. This must never happen.");
    process.exitCode = 1;
  }
} finally {
  night.close();
}
