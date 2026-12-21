# Knowledge Keeper

> Your most experienced developer is leaving. What happens to the code only they understand?

Overnight, a small crew of agents finds important code with one main author, locks in how it behaves with tests, and recovers why it works that way from the project's history. Every reason must point to evidence. When there is none, the crew writes a question for the author instead of guessing.

**Status:** one item runs from start to finish with `npm run item`. The Gatekeeper (push, pull request, quality gate, merge), the night and the letter are not built yet. This repository also holds the spikes that tested the riskiest assumptions, the record keeper that makes a restart safe, and the Surveyor and source checks that choose the work. The design is in [docs/SPEC.md](docs/SPEC.md) and the spike results are in [docs/FINDINGS.md](docs/FINDINGS.md).

## Setup

Needs Node 22.18 or newer (`.nvmrc` names the version used here).

```sh
nvm use
npm ci
npm run typecheck && npm run lint && npm test
```

The tests start and kill real processes and read their start times with `ps`, so run them in a normal terminal, not inside a sandbox that blocks `ps`.

## What survives a crash

`openNight()` in `src/night.ts` starts and resumes a night. It takes the lock, repairs the ledger, stops leftover processes, and asks the outside world about every action that was started but not confirmed. Only then does work go on.

| File under `runs/` | Holds |
|---|---|
| `<night>/ledger.jsonl` | Every outside action: `intent` before, `done` after |
| `<night>/checkpoints/<item>.json` | The last finished step of each work item |
| `processes.jsonl` | Every process the crew started, with its start time |
| `night.lock.<n>` | Who is running. The highest number counts |

`src/kill-and-restart.test.ts` kills a small crew at 32 points across all nine steps and checks that nothing outside happens twice, and that a finished investigation never calls the models again. It runs the same workflow as `npm run item` (`src/item/workflow.ts`), with scripted Historian and Skeptic models and fakes for git, GitHub, SonarQube, Tirion and the checks.

## Choosing the work and checking sources

The target is a clone of our fork in `.work/target/node-archiver`, which git ignores:

```sh
git clone https://github.com/Fahad-Dezloper/node-archiver.git .work/target/node-archiver
(cd .work/target/node-archiver && npm ci)
```

| Command | Does |
|---|---|
| `npm run survey -- --top 30` | Ranks the target's functions by main author's share, complexity, coverage from its own tests, and SonarQube issues when SonarQube has data. Writes `.work/survey/<commit>.json` |
| `npm run evidence -- <item>` | Collects the commits behind one surveyed function and the upstream pull requests they name, into `.work/cache/`. Uses `gh`, read only |

`src/quote-check.ts` keeps a reason only if its exact quote, ignoring whitespace, is in the commit, pull request or issue it names. Every other reason becomes a question for the author. Settings and their defaults are in `.env.example`, and no token is needed.

## One item: `npm run item`

```sh
npm run item -- core-finalize
npm run item -- core-finalize --dossier fixtures/verified/core-finalize.json
```

| Step | Who | What |
|---|---|---|
| investigate | Historian, then Skeptic | Two Omega agents with a real Omega handoff, by default on Claude Code (`src/crew/claude-code-provider.ts`). The Historian proposes behaviours and reasons with exact quotes. The Skeptic tries to reject each reason. Commit and pull request text reaches them only as marked, untrusted data |
| verify | Code | The quote checker has the final word. A reason it refuses becomes a question for the main author, and so does a quote shorter than 4 words or 20 characters |
| write | Scribe: headless Tirion under Omega | Writes one test file and one why-note in its own git worktree, `.work/worktrees/<item>` on branch `keeper/<item>` |
| check | Code | Only `test/**` and `docs/why/**` changed, the target's tests pass three times, and each new test fails when the behaviour it names is broken in a scratch copy |

- **It never pushes, opens a pull request or merges.** It ends with a `parked` verdict that says so.
- **The same command resumes.** Finished steps are skipped, and a Tirion session that ended without a result continues.
- **Models come from the operator's own Claude Code sign-in by default.** The Historian and the Skeptic run through the unmodified `claude` CLI (`claude -p`, no tools), which uses the plan you signed in with. The crew never reads, copies or stores Claude credentials. It only starts the binary and checks sign-in with `claude auth status --json`. If Claude Code is not found or not signed in, the command says so and stops before the Historian, having written nothing.
- **Anyone else brings their own sign-in or key.** Sign in to your own Claude Code, or set `KEEPER_MODEL_PROVIDER=api` with a model and its key in the environment or `.env`. See `.env.example` for the names.
- **`--night <name>` and `--round <n>`** run the item again, in a separate ledger or as a new Scribe round in a new worktree and branch, without touching an earlier run.
- **`--dossier` skips the models.** It takes a hand-written VerifiedDossier, whose quotes still go through the quote checker.
- **Where it must run.** The Scribe starts Tirion in Omega's macOS sandbox, which cannot start inside another sandbox, so run it from a normal terminal. It also needs a signed-in `tirion` and uses model quota.
- **Exit codes:** 0 finished, 2 no model (Claude Code not found or not signed in), 3 Tirion's result is unknown (run again), 75 paused for a model usage limit (run again after the reset).

## Spikes

| Command | Question | Needs |
|---|---|---|
| `npm run spike:1` | Does Tirion run inside Omega's `LocalSandbox` with its saved sign-in? | macOS, a signed-in `tirion`; uses model quota |
| `npm run spike:2` | Does a session with our own id continue after a kill? | The same |
| `npm run spike:3` | Does an Omega workflow resume after SIGKILL without repeating finished steps? | Nothing extra |
| `npm run spike:4` | Do Omega's timeout and cancel stop Tirion's Claude processes too? | The same as `spike:1` |
| `npm run spike:5` | Can a restart stop a Tirion that outlived its crew? | The same as `spike:1` |
| `npm run spike:6` | Can a headless Tirion start Tirion's shared background service? | The same as `spike:1` |
| `npm run spike:7` | What is the tightest shell sandbox and network setup the Scribe can use? | The same as `spike:1` |

## License

[MIT](LICENSE)
