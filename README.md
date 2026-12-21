# Knowledge Keeper

[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=Fahad-Dezloper_knowledge-keeper&metric=alert_status)](https://sonarcloud.io/project/overview?id=Fahad-Dezloper_knowledge-keeper)

> Your most experienced developer is leaving. What happens to the code only they understand?

Knowledge Keeper is a crew of agents that works overnight on a repository where most of the important code was written by one person. It picks the functions that one main author owns, that are complex and that the tests barely touch. It locks in how they behave today with new tests, and it recovers *why* they work that way from the project's commits, pull requests and issues. Every reason must quote its source word for word, and code checks that the quote is really there. When there is no evidence, the crew writes a question for the author instead of guessing. In the morning you get a one-page handover letter with every line linked to evidence. The target used here is a fork of [node-archiver](https://github.com/archiverjs/node-archiver) (MIT).

## How it works, in three minutes

```
select -> investigate -> verify -> write -> check -> publish -> gate -> merge -> record
```

| Role | Kind | Job |
|---|---|---|
| **Surveyor** | Code | Ranks functions by the main author's share (git blame) x complexity x missing coverage, plus open SonarQube issues when there are any |
| **Historian** | Omega agent | Reads the function, its commits and the PRs they name. Proposes behaviours to lock in, with reasons that quote a source exactly |
| **Skeptic** | Omega agent, a different model | Tries to reject each reason. Historian -> Skeptic is a real Omega handoff |
| **Quote checker** | Code | Has the final word: a quote that is not word for word in the source it names is dropped and becomes a question |
| **Scribe** | Tirion, headless, inside Omega's sandbox | Writes one test file and one why-note in its own git worktree. The only role that edits files |
| **Gatekeeper** | Code | Checks the changed paths, runs the target's tests 3 times, breaks each behaviour in a scratch copy to prove its test can fail, opens a PR in the fork, waits for CI and the **SonarQube quality gate** on the exact head commit, sends failures back to Tirion at most twice, then merges or parks |
| **Letter writer** | Omega agent | Writes the letter from the ledger's facts only. Code deletes any line whose number, link, PR, commit or question is not in the facts, and falls back to a template letter if a required part goes missing |

- **Omega** (`@future-agi/omega-core` 1.7.0) runs the agents, the handoff, the crash-safe workflow, and the sandbox and supervisor that confine Tirion.
- **Tirion** is the coding agent that writes the tests. It runs headless with a fixed set of variables (`HOME`, `USER`, `PATH`), writes only in its worktree, and reaches only the model's host. Its exit code is never trusted: the crew looks at the files that changed.
- **SonarQube** is used twice. It helps the Surveyor choose the work, and its quality gate must be `OK` for the PR's exact head commit before anything merges. The gate is the built-in one, unchanged.
- **Crash safety.** Every outside action logs `intent` before and `done` after in `runs/<night>/ledger.jsonl`. On restart the crew checks the real world (the branch, the PR, the merge) before it repeats anything. Branch names are fixed per item, so a PR is never opened twice. The same command starts and resumes.

The rules that code enforces, and the tests that prove each one, are listed in [docs/FINDINGS.md](docs/FINDINGS.md#spec-section-3-where-each-rule-is-enforced). The design is in [docs/SPEC.md](docs/SPEC.md).

## Setup on a clean Mac

You need:

1. **Node 22.18 or newer.** `.nvmrc` names 22.20.0, the version used here: `nvm install && nvm use`.
2. **Tirion**, installed at `~/.local/bin/tirion` and signed in.
3. **Claude Code**, signed in with your own plan (`claude`, then sign in). Or bring an API key you supply: set `KEEPER_MODEL_PROVIDER=api`, a model and its key in `.env` (see `.env.example`). The crew never reads, copies or stores Claude credentials. It only starts the `claude` binary.
4. **gh**, signed in (`gh auth login`). The crew uses it to read PRs and, with `--publish`, to push, open a PR and merge in your fork only.
5. **A fork you own** of the target, with GitHub Actions turned on in its Actions tab, and a SonarQube Cloud scan that runs in CI for every pull request push: automatic analysis analyses only a PR's first head. The fork here has a `sonarcloud` job with a `SONAR_TOKEN` secret. Its `sonar-project.properties` should set `sonar.tests=test`, or a PR that only adds tests fails the coverage condition.

```sh
git clone https://github.com/Fahad-Dezloper/knowledge-keeper.git
cd knowledge-keeper
nvm use
npm ci
npm run typecheck && npm run lint && npm test
```

The tests start and kill real processes and read their start times with `/bin/ps`. Run them in a normal terminal, not inside a sandbox that blocks `ps`.

Point the crew at your fork. Every setting and its default is listed in `.env.example`. Set the fork and SonarQube settings in the environment: only the model settings are also read from `.env`.

```sh
git clone https://github.com/<you>/node-archiver.git .work/target/node-archiver
(cd .work/target/node-archiver && npm ci)
export FORK_REPO=<you>/node-archiver SONAR_ORGANIZATION=<your-org> SONAR_PROJECT_KEY=<your-project-key>
npm run survey -- --top 30
```

The crew refuses to run if any remote of the target clone, or the base of a PR, is anything other than `FORK_REPO`. It never writes to the upstream project.

## Running it

| Command | Does |
|---|---|
| `npm run survey -- --top 30` | Ranks the target's functions into `.work/survey/<commit>.json` |
| `npm run item -- <item>` | One item through investigate, verify, write and check. It never pushes |
| `npm run item -- <item> --dossier fixtures/verified/core-finalize.json` | The same with a hand-written dossier in place of the models. The dossier must be a `.json` file under `fixtures/` or `.work/` |
| `npm run item -- <item> --publish` | Adds publish, gate and merge on your fork |
| `npm run night -- --night 2026-12-22 --hours 6` | The whole night: ranked items one at a time until the deadline, then the letter. Run the same command again after a crash to resume |
| `scripts/night-with-chaos.sh --night <name> --hours 6` | The night, killed with SIGKILL at a random moment and started again, to show that it recovers |
| `scripts/pull-the-plug.sh` | The kill test on fakes, in about 12 s. A fake night is killed while the fake Tirion is writing, started again, and checked: no action, outside call or finished step ran twice. Needs no model, network or target |
| `npm run test:coverage` | All tests with v8 coverage of `src/`. The report goes to `coverage/` (`lcov.info`, an HTML report, a summary). It fails below 80% of lines |

Exit codes of `npm run item`: 0 finished, 1 error, 2 no model, 3 Tirion's result unknown (run again), 75 paused for a usage limit (run again after the reset). `npm run night` waits out a usage limit by itself, and exits 73 if another copy holds the lock.

## Where the logs and the letter are

Everything about one night is in `runs/<night>/`:

| File | Holds |
|---|---|
| `night.log` | One line per event (`ISO-time LEVEL step item message`), heartbeats, `CHAOS` and `RESUME` lines, and a summary block at the end |
| `ledger.jsonl` | Append-only. Every outside action (`intent`, `done`), every verdict, and the night's starts, resumes, crashes, pauses and stops |
| `trace.jsonl` | The Omega trace of the workflow and the agents |
| `letter.md`, `letter.html` | The morning letter: summary; what is safe now; what needs you; questions for the main author; what looks wrong; what failed, including crashes; before and after test counts; details folded below. The HTML page is self-contained |

`runs/processes.jsonl` lists every process the crew started, with its start time, so a restart can stop leftovers without ever killing an unrelated process.

## Honest limitations

- **No real PR has merged yet.** In task 8, the SonarQube scan ran in CI and analysed PR #1's exact head, and all three checks passed. The quality gate was ERROR (new coverage 0%, because test files were counted as code), so the Gatekeeper parked it. Merge, repair rounds and the bad-PR demo are tested with fakes only. See [FINDINGS](docs/FINDINGS.md).
- **Time per item is not measured yet**, because no item has finished the gate. The steps before the gate took about 2.8 minutes in the rehearsal.
- **A PR that only adds tests has no new source code**, once `sonar.tests` marks `test/` as tests. Then SonarQube's coverage condition has nothing to measure, the gate judges the quality of the test code, and the crew's own checks (allowed paths, tests x3, can-fail) carry the rest. Without `sonar.tests`, the coverage condition fails such a PR.
- **Tirion's own shell sandbox does not start inside Omega's.** Tirion runs with Omega's limits only. It also needs read access to `~/Library/Keychains` for the Claude sign-in. Omega's egress allow-list limits the network to the model's host, as spike 7 measured.
- **macOS only.** The sandbox, `caffeinate` and the process search were run on macOS. Linux is covered by sample data only.
- **Cost is not measured** on the Claude Code route, so the letter leaves it out.
- **Spikes are experiments.** `spikes/` holds the throwaway scripts that tested the riskiest assumptions (`npm run spike:1` to `spike:7`). They need a signed-in Tirion and use model quota. Only `spikes/03-crash-safe-workflow.test.ts` runs in `npm test`. They are outside `src/` and are not counted in the coverage figure.
- **Coverage.** Line coverage of `src/` is 80.8%, measured with `npm run test:coverage` on Dec 21, 2026. Nothing under `src/` is excluded except the test files themselves. The command-line entry points (`src/*-cli.ts`, `src/bad-pr-demo.ts`) and the test helpers that run as child processes (`src/testing/fake-tirion.ts`, `crew-child.ts`, `fake-claude.ts`, `lock-child.ts`) are counted, but they show 0% because tests run them in separate processes, which v8 coverage in Vitest does not follow.

## Built with

- **Tirion** wrote the product code: the crew, its tests and the scripts in this repository.
- **Claude Code** was used for planning, for writing Tirion's prompts (they are in [docs/PROMPTS.md](docs/PROMPTS.md)) and for review.
- **Omega** (`@future-agi/omega-core`, `-sdk`, `-memory` 1.7.0) runs the agents, the handoff, the workflow and the sandbox.
- **SonarQube Cloud** checks this repository on every push to `main`, and it gates every PR the crew opens on the target.

## License

[MIT](LICENSE)
