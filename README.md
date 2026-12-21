# Knowledge Keeper

> Your most experienced developer is leaving. What happens to the code only they understand?

Overnight, a small crew of agents finds important code with one main author, locks in how it behaves with tests, and recovers why it works that way from the project's history. Every reason must point to evidence. When there is none, the crew writes a question for the author instead of guessing.

**Status:** the crew is not built yet. This repository holds the spikes that tested the riskiest assumptions, the record keeper that makes a restart safe, and the Surveyor and source checks that choose the work. The design is in [docs/SPEC.md](docs/SPEC.md) and the spike results are in [docs/FINDINGS.md](docs/FINDINGS.md).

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

`src/kill-and-restart.test.ts` kills a small crew at 27 points across all nine steps and checks that nothing outside happens twice. It uses fakes for git, GitHub, SonarQube and Tirion.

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

## Spikes

| Command | Question | Needs |
|---|---|---|
| `npm run spike:1` | Does Tirion run inside Omega's `LocalSandbox` with its saved sign-in? | macOS, a signed-in `tirion`; uses model quota |
| `npm run spike:2` | Does a session with our own id continue after a kill? | The same |
| `npm run spike:3` | Does an Omega workflow resume after SIGKILL without repeating finished steps? | Nothing extra |
| `npm run spike:4` | Do Omega's timeout and cancel stop Tirion's Claude processes too? | The same as `spike:1` |
| `npm run spike:5` | Can a restart stop a Tirion that outlived its crew? | The same as `spike:1` |
| `npm run spike:6` | Can a headless Tirion start Tirion's shared background service? | The same as `spike:1` |

## License

[MIT](LICENSE)
