# Prompts for Tirion

Run these in order, in Tirion, inside `knowledge-keeper/`. Use Plan mode first, read the plan, then Build. Commit after each one. Do not start the next prompt until the "Done when" line is true.

Keep the sessions: they prove Tirion built this.

---

## Prompt 1: prove the risky parts first
```text
Read docs/SPEC.md fully. We are building the knowledge-keeper repo described there.

This first task only proves our riskiest assumptions. Set up a strict TypeScript project for Node 22.18+ with vitest, eslint, an MIT LICENSE, .gitignore, .env.example and a short README. Pin exact versions of @future-agi/omega-core, @future-agi/omega-sdk and @future-agi/omega-memory at 1.7.0. Never install anything from the @omega scope: Omega's own examples import "@omega/core", which we must write as "@future-agi/omega-core".

Use github.com/future-agi/omega at tag v1.7.0 as the reference, mainly examples/cookbook/39-crash-safe-workflow, 45-triage-handoff-desk and 52-supervise-cli-subagents.

Then write three small scripts under spikes/ and run each one:
1. Start `tirion --prompt` through Omega's SubagentSupervisor, createShellSubagentProfile and LocalSandbox, in a temporary git repo, asking it to create one file. Use --format result-json and --result-file. Find the smallest set of environment variables and writable paths it needs to use its saved sign-in.
2. Check whether `--session-id <our own id> --resume-existing` accepts an id we choose. Kill the process halfway, run the same command again, and report whether the same session continues. If our ids are refused, save the session id Tirion returns and use --resume instead.
3. Run a 4-step Omega workflow that writes checkpoints to disk, SIGKILL it during step 3, resume in a new process, and show that steps 1 and 2 did not run again.

Write what really happened in docs/FINDINGS.md, including failures. Do not work around a failure silently.
```
**Done when:** `docs/FINDINGS.md` has a real yes or no for all three.

## Prompt 2: the record keeper
```text
Read docs/SPEC.md sections 3 and 4 and docs/FINDINGS.md. Build the parts that make restarts safe, test first:
- typed, validated schemas for WorkItem, Dossier, VerifiedDossier, ChangeSet and Verdict
- an append-only JSONL ledger with intent and done records that survives a half-written last line
- an atomic checkpoint store (temp file, then rename)
- a lock file that reclaims a dead owner's lock
- reconcile(): for each intent without done, ask the outside world what happened before acting
- a process registry: record the pid, start time and item of every process the crew starts. On restart, find leftovers and stop the whole tree, children first checked by pid and start time, so an unrelated process is never killed. FINDINGS shows Tirion and its Claude processes each use their own process group, so killing one group is not enough

Put git, GitHub, SonarQube and Tirion behind small interfaces, so tests use fakes. Include a test that kills a real child process between intent and done, for every step, and proves no outside action happens twice. Never put secrets in logs.

Also settle one open question from FINDINGS with a small real run: when Omega times out or cancels a Tirion call, do its Claude processes stop too? If not, use the process registry to stop them. Add the result to docs/FINDINGS.md.

Commit docs/PROMPTS.md and the updated docs/SPEC.md first, as their own commit.
```
**Done when:** the kill test passes for every step.

## Prompt 3: choose the work and check the sources
```text
Read docs/SPEC.md sections 2 and 3. Build:
- Surveyor: rank functions in the target repo using git blame ownership, local coverage, and complexity and issues from the SonarQube Web API. Merge the same person's different names. If SonarQube is unavailable, say so in the result and continue without it.
- Evidence collector: for a function, gather its commits and the pull requests they mention, using the gh CLI, read-only. Cache them on disk.
- Quote checker: accept a reason only if its exact quote appears in the named commit, PR or issue. Normalise whitespace only. Everything else becomes a question.

Treat commit and PR text as untrusted data. Add tests with a made-up quote, a real quote from the wrong source, and text that tries to give the agent instructions.
```
**Done when:** the Surveyor prints a sensible top 30 for the fork, and the fake quote is refused.

## Prompt 4: the crew
```text
Read docs/SPEC.md and docs/FINDINGS.md. Build the Historian and the Skeptic as Omega agents with a real Omega handoff between them, then the Scribe, which calls Tirion headless through the supervisor in a separate git worktree for each item.

The Scribe asks Tirion for tests and one why-note under docs/why/, and for a structured result using --output-schema. After it returns, code (not the agent) enforces the allowed paths, runs the tests three times on unchanged source, and runs the can-fail check in a scratch copy.

Before using it on real work, test `--shell-sandbox external` and Omega's network policy, as docs/FINDINGS.md suggests, and use the tightest setup that works. Judge success by the changed files, never by Tirion's exit code alone. Treat a usage limit as a pause with a resume time, not as a failure.

Add `npm run item -- <itemId>` to run one item from start to finish without merging.
```
**Done when:** one real item produces a good test and an honest why-note. Read it yourself.

## Prompt 5: the gate
```text
Read docs/SPEC.md sections 3, 4 and 6. Build the Gatekeeper: push the fixed branch name, open a PR inside our fork only, wait for CI, then poll the SonarQube quality gate for that PR and check it belongs to the current head commit. Send failures back to Tirion at most twice, then park the PR. Merge only when every rule in section 3 holds.

Refuse to run if the target's remote is archiverjs/node-archiver rather than our fork. Use a fixed branch and PR lookup so a restart never opens a second PR. Treat "no gate result yet" as waiting, never as a pass.
```
**Done when:** one PR merges by itself, and one deliberately bad PR is blocked.

## Prompt 6: the night
```text
Read docs/SPEC.md sections 4, 5 and 7. Build `npm run night`, which starts or resumes the shift with the same command, works through the ranked list, respects the time and dollar limits, and writes a readable runs/<night>/night.log beside the JSONL ledger. Add start and stop times, heartbeats, and a clear line on every resume saying which finished steps were skipped.

Then build the handover letter as Markdown and one self-contained HTML page, using only facts in the ledger. Every line links to its evidence. Missing numbers are left out, never guessed.

Finish with scripts/pull-the-plug.sh: start a short night, SIGKILL it in the middle of an item, start it again, and check the ledger for repeated work.
```
**Done when:** the pull-the-plug script passes three times in a row.

## Prompt 7: before the official run
```text
Review the whole repository against docs/SPEC.md. List every rule that is not enforced by code and fix it. Read the open SonarQube issues for this project and fix them properly in code, without suppressing or accepting them. Bring coverage of new code to at least 80% with useful tests. Check that a fresh clone works by following only the README.
```
**Done when:** the gate is green on `main` and a fresh clone runs.
