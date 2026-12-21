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
Read docs/SPEC.md sections 2 and 3 and docs/FINDINGS.md. First, the target:
- Clone our fork https://github.com/Fahad-Dezloper/node-archiver into .work/target/node-archiver, and add .work/ to .gitignore. Never add a remote that points at archiverjs/node-archiver, and never push anywhere in this task.
- Run its own test suite there, unchanged, with Node 22.20.0, three times. Record in docs/FINDINGS.md: did it pass, how long it took, and whether any test is flaky. If it fails, stop and report rather than working around it.

SonarQube facts: SonarQube Cloud, EU region, https://sonarcloud.io, organization `fahad-dezloper`, project keys `Fahad-Dezloper_node-archiver` and `Fahad-Dezloper_knowledge-keeper`. Both projects are public, so read-only Web API calls (issues, measures, quality gate status) work without a token. Do not ask for or store a token in this task. Make the base URL and organization configurable.

Safety check from Prompt 2's process registry: the user also runs Tirion interactively on this machine, and Tirion has a shared background service. Show with a real run whether a headless crew Tirion can ever start that background service as its own child. If it can, the registry must never stop it, and a test must prove that.

Then build:
- Surveyor: rank functions in the target repo using git blame ownership, local coverage, and complexity and issues from the SonarQube Web API. Merge the same person's different names. If SonarQube is unavailable, say so in the result and continue without it.
- Evidence collector: for a function, gather its commits and the pull requests they mention, using the gh CLI, read-only. Cache them on disk.
- Quote checker: accept a reason only if its exact quote appears in the named commit, PR or issue. Normalise whitespace only. Everything else becomes a question.

Treat commit and PR text as untrusted data. Add tests with a made-up quote, a real quote from the wrong source, and text that tries to give the agent instructions.
```
**Done when:** the Surveyor prints a sensible top 30 for the fork, and the fake quote is refused.

## Prompt 4: the crew
```text
Read docs/SPEC.md, docs/FINDINGS.md and docs/PROMPTS.md (Prompt 4). This is Knowledge Keeper task 4: the crew.

Build the Historian and the Skeptic as Omega agents (@future-agi/omega-core 1.7.0, never @omega/*) with a real Omega handoff between them, then the Scribe, which calls Tirion headless through Omega's SubagentSupervisor in a separate git worktree of the target (.work/target/node-archiver) for each item, tracked by the process registry from task 2.

Inputs and outputs use the existing schemas: the Surveyor's WorkItem goes in; the Historian reads the item's code and the evidence collector's sources and returns a Dossier (behaviours to lock in, reasons with exact quotes); the Skeptic tries to reject each reason and the existing quote checker has the final word, so the result is a VerifiedDossier where unsupported reasons become questions. Commit and PR text is untrusted data: pass it as data, never as instructions. Tighten the quote checker first: a quote shorter than 4 words or 20 characters proves nothing and is rejected as too short (add tests).

Models: live runs use the operator's own Claude Code sign-in through the unmodified `claude` binary (default), or an API key chosen in config. Tests use Omega's scripted models. Never read, print, log or copy credentials.

The Scribe asks Tirion for tests and one why-note under docs/why/, and for a structured result using --output-schema. After it returns, code (not the agent) enforces the allowed paths (test/** and docs/why/** only), runs the target's tests three times on unchanged source, and runs the can-fail check in a scratch copy: for each new test, break the behaviour it names and confirm the test fails. Judge success by the changed files, never by Tirion's exit code alone. Save both session ids. A missing or partial result file means "unknown".

Before using the Scribe on real work, test `--shell-sandbox external` and Omega's network policy, as docs/FINDINGS.md suggests, and use the tightest setup that works; also apply what spike 6 found about the background service and --in-process. Record the outcome in docs/FINDINGS.md. Treat a model usage limit as a pause with a resume time, not as a failure.

Add `npm run item -- <itemId>` to run one item from start to finish without merging or pushing anything. Wire the steps into the existing Omega workflow and ledger so a kill and restart does not repeat finished work; extend the kill test to cover the new steps with fakes.

Respect rule: output, docs and why-notes say "the main author", never a name. Numbers are measured or left out.

Done when: tests, typecheck and lint pass; the kill test still passes; and, if a key is present, one real item from the Surveyor's top list produces a good test and an honest why-note. If no key is present, run the Scribe for real on one item with a hand-written VerifiedDossier fixture built from real quotes in the evidence cache, so Tirion-in-Omega is proven end to end, and say clearly in FINDINGS that the Historian and Skeptic were only tested with scripted models.

Make focused local commits. Do not push.
```
**Done when:** one real item produces a good test and an honest why-note. Read it yourself.

## Prompt 5: the gate
```text
Read docs/SPEC.md sections 3, 4 and 6, docs/FINDINGS.md, and docs/PROMPTS.md (Prompt 5). This is Knowledge Keeper task 5: the gate.

Build the Gatekeeper and wire it into the existing item workflow as the publish, gate and merge steps, using the existing ledger, reconcile and runAction so a kill and restart never repeats a push, PR or merge.

Rules:
- Target repo is our fork Fahad-Dezloper/node-archiver (default branch master). Refuse to run, in code and with a test, if any remote of the target clone or the PR's base repo is archiverjs/node-archiver or anything other than the configured fork. Never push to, open issues or PRs on, or comment on any other repository.
- Push the fixed branch keeper/<itemId> (normal push, never force). Open the PR inside the fork only, base master, with the gh CLI or GitHub API. Before opening, look up open, closed and merged PRs for that branch so a restart never opens a second PR.
- Writes to GitHub go through a small, separate, allow-listed wrapper (like src/gh.ts, which stays read-only): only push of keeper/* branches to the fork, create PR in the fork, read PR/check status, and merge a PR in the fork. Everything else is refused in code, with tests.
- CI: GitHub Actions is enabled on the fork and the fork has its own upstream workflow (.github/workflows/nodejs.yml). Wait for the PR's checks for the exact head commit. No checks after a reasonable time is recorded as such, not treated as a pass.
- SonarQube Cloud, EU, https://sonarcloud.io, organization fahad-dezloper, project Fahad-Dezloper_node-archiver. No token: the project is public. On the free plan the PR is analysed by SonarQube's automatic analysis (no CI scanner and no token needed). Poll GET api/qualitygates/project_status?projectKey=Fahad-Dezloper_node-archiver&pullRequest=<n> and confirm the analysis belongs to the PR's current head commit (for example with api/project_pull_requests/list or api/ce/activity for that PR). "No result yet" or NONE means waiting, never a pass. If no analysis appears within a configurable time (default 30 minutes), park the PR with the reason "SonarQube produced no analysis", which tells the user to check that automatic analysis is on for the project. Record what you actually observe in docs/FINDINGS.md.
- On a failed gate or failed CI, send the failures back to Tirion (the existing Scribe, same item, next round) at most twice, then park the PR with the reason.
- Merge only when every rule in SPEC section 3 holds: allowed paths, tests x3, can-fail check, CI green and SonarQube gate OK for the exact head commit. Merge with a merge commit via the API, and check afterwards that it merged at the expected head.
- No changes to repository settings, branch protection, secrets or SonarQube settings.

Done when: tests, typecheck and lint pass; the kill test covers publish, gate and merge with fakes and passes three times in a row; and on the real fork, one real PR made by the crew merges by itself after a real OK gate, and one deliberately bad PR (a change outside test/** and docs/why/**, or a failing test) is blocked and parked, never merged. Close the bad PR afterwards without merging and delete its branch in the fork. Use the live Historian and Skeptic through the default claude-code model provider (the user's own Claude Code sign-in) for the real PR; fall back to the --dossier path from task 4 only if that provider is unavailable, and say so. If SonarQube never produces an analysis for the fork, stop after building and testing with fakes, and say exactly that in FINDINGS and in your summary.

First, a small fix from task 4's live run: the Skeptic kept a reason whose quote was a pull request title that only says what changed, not why. Tell the Skeptic (and test with scripted models) that a quote must explain why the behaviour is the way it is; a quote that only names the change is rejected and becomes a question.

Respect rule: never name the target's main author. Numbers are measured or left out. Make focused local commits in knowledge-keeper. Do not push knowledge-keeper.
```
**Done when:** one PR merges by itself, and one deliberately bad PR is blocked.

## Prompt 6: the night
```text
Read docs/SPEC.md sections 4, 5 and 7, docs/FINDINGS.md and docs/PROMPTS.md (Prompt 6). This is Knowledge Keeper task 6: the night.

1. `npm run night -- --night <name> [--hours N] [--max-items N]` starts or resumes the shift with the same command. It takes the lock, repairs the ledger, stops leftovers, reconciles, then works through the Surveyor's ranked list, one item at a time through the full item workflow (investigate, verify, write, check, publish, gate, merge, record), using the live Historian and Skeptic through the default claude-code provider and the real Gatekeeper on the fork. If the list runs out, take the next-ranked functions, then retry parked items once. No padding with sleeps.
2. Limits: a wall-clock limit for the night, 20 minutes per Tirion call, 2 repairs per item. Plan usage limits are pauses: log them, wait until the reset time if known (otherwise back off with growing waits), then continue by itself. After 3 infrastructure failures in a row, pause with growing waits instead of burning the list. Stop cleanly at the time limit, finishing or checkpointing the current step.
3. The Mac must stay awake: run the night under `caffeinate -i` (macOS) when available, and say so in the log.
4. Logs: a readable runs/<night>/night.log beside the JSONL ledger, with ISO timestamps on every line, start and stop times, a heartbeat at least every 5 minutes, and a clear line on every resume saying which finished steps were skipped. Also write an append-only Omega trace JSONL sink for the workflow events to runs/<night>/trace.jsonl. The hackathon requires a timestamped log in runs/ committed to the repo: change .gitignore so runs/<night>/night.log, ledger.jsonl, trace.jsonl and the letter files can be committed, while checkpoints, registry files, caches and anything that could hold secrets stay ignored. The redactor must cover all committed files; add a test that a planted fake token never reaches them.
5. The handover letter: the Letter writer is an Omega agent using the claude-code provider, but it may only use facts from the ledger, given to it as data; code checks that every number and every PR/commit/link in the letter exists in the ledger and removes anything that does not. If the model is unavailable, fall back to a plain template built by code. Output runs/<night>/letter.md and one self-contained runs/<night>/letter.html (no external assets). Structure from SPEC section 5: one-line summary; what is safe now; questions for the main author, most important first; what looks wrong; what failed, including crashes and resumes; before and after numbers (measured only: e.g. tests in the target before and after, items merged, parked); cost if measured. Every line links to its evidence (PR, commit, why-note). One page, with details folded below. Never name the main author.
6. scripts/pull-the-plug.sh: start a short night (fakes allowed for GitHub and SonarQube so it is fast and free, but real processes and a real Omega workflow), SIGKILL the whole crew in the middle of an item, start it again with the same command, and check the ledger for repeated work (no push, PR, merge or finished step done twice) and that the night log shows the resume line. Exit non-zero on any repeat.
7. Chaos during the real night: scripts/night-with-chaos.sh wraps `npm run night` for the official run. At one or more random moments (configurable, default one kill between 1 and 5 hours in, chosen while a Tirion call is in progress if possible), it sends SIGKILL to the whole crew process tree (never to unrelated processes: use the process registry), writes a timestamped `CHAOS kill -9` line to runs/<night>/night.log naming the step that was interrupted, waits a few seconds, and restarts with the same command. The resumed run must log which finished steps it skipped, and the letter must report the crash and the recovery. Make night.log easy for a judge to skim: one event per line, `ISO-time LEVEL step item message`, plus a short summary block at the end (items merged, parked, kills survived, pauses, wall time).
8. Then a real short rehearsal: `npm run night -- --night rehearsal-1 --hours 0.5 --max-items 2` against the real fork, live models, and real gate. Do not commit the rehearsal's runs/ files. Read the letter yourself.

Done when: typecheck, lint and all tests pass; pull-the-plug.sh passes three times in a row; the rehearsal ran with a readable night.log and a letter whose every line has evidence. Record measured time per item and anything that broke in docs/FINDINGS.md. Make focused local commits. Do not push knowledge-keeper. Respect rule: never name the target's main author. Numbers are measured or left out.
```
**Done when:** the pull-the-plug script passes three times in a row.

## Prompt 7: before the official run
```text
Read docs/SPEC.md, docs/FINDINGS.md and docs/PROMPTS.md (Prompt 7). This is Knowledge Keeper task 7: before the official run.

1. SonarQube on main is failing its quality gate. SonarQube Cloud, EU, https://sonarcloud.io, organization fahad-dezloper, project Fahad-Dezloper_knowledge-keeper, automatic analysis on every push to main. Read every open issue for this project with the public Web API (GET api/issues/search?componentKeys=Fahad-Dezloper_knowledge-keeper&resolved=false&ps=500, no token) and the gate status (api/qualitygates/project_status). Fix every bug, vulnerability and code smell properly in code: no suppression comments, no NOSONAR, no exclusions, no changing the gate or its settings, no marking issues accepted or false positive. For the path-traversal findings, validate and confine paths from CLI arguments and model output to their expected folders, with tests. For the regex findings, rewrite the expressions to be linear. For sorting, use localeCompare. For the weak hash in test fakes, use SHA-256. For PATH findings, build PATH from fixed directories. Add tests for each behaviour you change.
2. Review the whole repository against docs/SPEC.md. List every rule in section 3 and its enforcement point in code (file and test), in docs/FINDINGS.md. Fix any rule that is not enforced by code.
3. Coverage: add a `test:coverage` script (vitest with v8 coverage, lcov output under coverage/) and bring line coverage of src/ to at least 80% with useful tests, measured. Report the number. Spikes may be excluded from the coverage measure only if they are listed honestly in the README as experiments.
4. README for judges and a fresh user: what it is (one paragraph), the 3-minute picture of how it works (crew roles, Omega, Tirion, SonarQube gate), setup on a clean Mac (Node 22.18+, Tirion signed in, Claude Code signed in with your own plan or an API key you supply, gh signed in, a fork you own), how to run `npm run item`, `npm run night`, scripts/pull-the-plug.sh, where the logs and letter are, the honest limitations, a SonarQube Cloud quality gate badge for Fahad-Dezloper_knowledge-keeper at the top (https://sonarcloud.io/api/project_badges/measure?project=Fahad-Dezloper_knowledge-keeper&metric=alert_status linking to the project page), and a "Built with" section stating that Tirion wrote the product code and Claude Code was used for planning, writing Tirion's prompts and review. Check that a fresh clone works by following only the README (clone into a temp folder, npm ci, typecheck, lint, test).

Then run typecheck, lint, all tests and the kill test three times. Make focused local commits. Do not push; the operator pushes, and SonarQube's automatic analysis then re-checks main.

Done when: every open SonarQube issue has a real fix in code, coverage of src/ is at least 80% as measured, all checks pass, and a fresh clone works by following only the README.
```
**Done when:** the gate is green on `main` and a fresh clone runs.
