# Knowledge Keeper

> Your most experienced developer is leaving. What happens to the code only they understand?

Overnight, a small crew of agents finds important code with one main author, locks in how it behaves with tests, and recovers why it works that way from the project's history. Every reason must point to evidence. When there is none, the crew writes a question for the author instead of guessing.

**Status:** the crew is not built yet. This repository holds the spikes that tested the riskiest assumptions, and the record keeper that makes a restart safe. The design is in [docs/SPEC.md](docs/SPEC.md) and the spike results are in [docs/FINDINGS.md](docs/FINDINGS.md).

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
