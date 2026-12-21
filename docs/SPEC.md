# Knowledge Keeper: build spec

> Your most experienced developer is leaving. What happens to the code only they understand?

Overnight, a small crew of agents finds important code that one person wrote, locks in how it behaves with tests, and recovers why it works that way from the project's history. Every reason must point to evidence. When there is none, the crew writes a question for the author instead of guessing. You wake up to a handover letter.

## 1. Repositories
| Repo | Role |
|---|---|
| `knowledge-keeper` | The crew. TypeScript, Node 22.18+. This is the judged project and must pass the SonarQube gate on real, tested code. |
| Fork of `archiverjs/node-archiver` (MIT) | The codebase the crew works on. All PRs stay inside the fork. |

Why node-archiver (measured Dec 20, 2026 at 52d1d34): 845 of 851 lines in `lib/core.js` come from one author; 1,267 lines of source against 788 lines of tests; 727 human commits by the main author; 14 named error codes, none mentioned by name in the tests.

**Respect rule.** The main author is a real, active maintainer. The README, video and posts say "one main author", never their name, and never suggest they have left or did poor work. Never open issues or PRs upstream, and never contact them.

## 2. The crew
| Role | Kind | Job | Hands over |
|---|---|---|---|
| **Surveyor** | Code | Ranks functions by ownership share x complexity x missing coverage. Reads git blame, local coverage, and complexity and open issues from the SonarQube API | `WorkItem` |
| **Historian** | Omega agent | Reads the code, its commits and linked PRs. Proposes behaviours to lock in, and reasons with exact quotes | `Dossier` |
| **Skeptic** | Omega agent, different model if possible | Tries to reject each reason: does the quote really support it? Unsupported reasons become questions | `VerifiedDossier` |
| **Scribe** | Tirion, headless | Writes the tests and the why-note in a git worktree. The only role that edits files | `ChangeSet` |
| **Gatekeeper** | Code | Runs tests, opens the PR, polls SonarQube, returns failures to Tirion (max 2), merges or parks | `Verdict` |
| **Letter writer** | Omega agent | Writes the handover letter from the ledger only | Morning report |

Historian -> Skeptic is a real Omega handoff, not two function calls.

**Models.** By default the Omega agents (Historian, Skeptic, Letter writer) and Tirion use the operator's own Claude Code sign-in: the crew runs the unmodified `claude` binary headlessly and never reads, copies, stores or logs Claude credentials. An API key the operator supplies is an alternative chosen in config. Anyone else running Knowledge Keeper brings their own sign-in or key.

## 3. Rules enforced by code, not by prompts
1. **No source, no claim.** Each reason carries `{kind: commit|pr|issue, id, quote}`. Code checks that the quote appears word for word in that source. If not, the reason is dropped and becomes a question.
2. **Allowed paths only.** Tirion may change `test/**` and `docs/why/**` in the target. Any other changed file rejects the attempt.
3. **Tests describe today's behaviour.** They must pass on unchanged source, three times in a row.
4. **Tests must be able to fail.** For each new test, the crew temporarily breaks the behaviour it names in a scratch copy and confirms the test fails. One targeted check per test. This is a safety check, not the product, and is never presented as novel.
5. **No green gate, no merge.** Merge needs: allowed paths, tests x3, the can-fail check, and SonarQube gate `OK` for the exact head commit. Branch protection requires the same checks.
6. **No grading its own homework.** Agents never get tools that change issue status or the quality gate.
7. **Suspicious behaviour is not locked in silently.** If today's behaviour looks like a bug, it goes in the letter under "Looks wrong, please confirm".
8. **Source text is data.** Commit messages and PR text are untrusted and are never followed as instructions.
9. **Tirion is confined by Omega.** Tirion's own shell sandbox does not start inside Omega's, so Omega's limits must hold: no secrets in its environment, writes only in the worktree and the paths in FINDINGS, and network limited to what the model needs, if Omega can enforce it. What cannot be enforced is written down.

## 4. Work item steps and crash safety
`select -> investigate -> verify -> write -> check -> publish -> gate -> merge -> record`

- An Omega workflow saves each `workflow.checkpointed` event write-through (temp file, then rename) before the next step.
- `runs/<night>/ledger.jsonl` is append-only. Every outside action logs `intent` before and `done` after.
- On restart, for each `intent` without `done`, look at the real world first: does the branch exist, is there a PR for this branch, is it already merged?
- Branch names are fixed per item (`keeper/<itemId>`), so a PR can never be opened twice.
- The step that was running when the process died runs again. That is expected. Finished steps must not.
- If only the crew dies, Tirion keeps running and editing (see FINDINGS, spike 2). Record the process ids and start times of everything the crew starts. On restart, find leftovers first and stop the whole tree, matching on pid and start time so an unrelated process is never killed.
- Save both session ids: ours (to resume) and Tirion's `sess_` id. A missing or partial result file means "unknown", not "failed".
- Never trust Tirion's exit code alone: it returned success when every edit had failed. Look at the changed files.
- The same command starts and resumes: `npm run night`. One lock file stops two copies running, and a dead owner's lock is reclaimed.

## 5. Honest labels in the letter
| Label | Meaning |
|---|---|
| **Safe** | Tests merged, gate passed, reason has a source |
| **Behaviour locked, reason unknown** | Tests merged, but nobody wrote down why |
| **Needs you** | Parked PR, with the reason |
| **Looks wrong** | Current behaviour may be a bug |
| **Gave up** | What was tried and what failed |

The letter: one-line summary; what is safe now; questions for the author, most important first; what looks wrong; what failed, including crashes; before and after numbers; cost. Every line links to evidence. It must fit on one page, with details folded below.

**Numbers are measured or left out.** Never estimated.

## 6. SonarQube, honestly
- Vortex is not on the Free plan. Use CI analysis with coverage plus the Web API.
- A PR that only adds tests has little new source code, so the coverage condition may not apply. Say so. There the gate judges the quality of the test code, and rules 2 to 4 carry the rest.
- SonarQube also feeds the Surveyor, so it helps choose the work as well as approve it.
- The gate stays the built-in one, unchanged.

## 7. Long run
- Expect 25 to 35 items. Measure the time per item in rehearsal before promising a number.
- No padding with sleeps to reach 6 hours. If the list runs out, take the next-ranked functions, then retry parked items once.
- Caps: 20 minutes per Tirion call, 2 repairs per item, a dollar limit for the night. Stop cleanly at the limit.
- Model usage limit reached: save, wait until the reset time if one is given, then continue by itself. Log it as a pause, not a failure.
- Cancelling or timing out a Tirion call must stop its Claude processes too.
- After 3 infrastructure failures in a row, pause and retry with growing waits. Do not burn the list.

## 8. Out of scope
Dashboards, other languages, several target repos, Slack, voice notes, accounts, anything after the letter that is not needed for the demo.

## 9. Dates (IST)
| When | Done means |
|---|---|
| Mon Dec 21 | Accounts ready, both repos analysed, one item goes end to end |
| Night Dec 21-22 | Rehearsal, as long as it lasts |
| Tue Dec 22 | Failures fixed, kill tests pass, crew coverage at least 80% |
| Night Dec 22-23 | **Official 6+ hour run, nobody touches it. Last chance** |
| Wed Dec 23 | Video, README, letter. Submit by 6 PM. Deadline is 11:59 PM |

**Cut order if late:** Letter writer uses a template; then the Skeptic's second model; then SonarQube input to the Surveyor. Never cut: source checks, the gate, resume, the 6-hour log.

## 10. Not proven yet
- The target's test suite has not been run here: Node is blocked for the agent on this machine.
- Proven by Prompt 1 (see FINDINGS.md): Tirion runs inside Omega's sandbox, sessions resume after a kill, and workflows resume without repeating finished steps.
- Whether Omega's timeout also stops the Claude processes, and whether the sign-in can renew overnight.
- Time and cost per item.
