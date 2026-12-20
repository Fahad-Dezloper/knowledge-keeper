# Knowledge Keeper

> Your most experienced developer is leaving. What happens to the code only they understand?

Overnight, a small crew of agents finds important code with one main author, locks in how it behaves with tests, and recovers why it works that way from the project's history. Every reason must point to evidence. When there is none, the crew writes a question for the author instead of guessing.

**Status:** the crew is not built yet. This repository currently holds spikes that test the riskiest assumptions. The design is in [docs/SPEC.md](docs/SPEC.md) and the spike results are in [docs/FINDINGS.md](docs/FINDINGS.md).

## Setup

Needs Node 22.18 or newer (`.nvmrc` names the version used here).

```sh
nvm use
npm ci
npm run typecheck && npm run lint && npm test
```

## Spikes

| Command | Question | Needs |
|---|---|---|
| `npm run spike:1` | Does Tirion run inside Omega's `LocalSandbox` with its saved sign-in? | macOS, a signed-in `tirion`; uses model quota |
| `npm run spike:2` | Does a session with our own id continue after a kill? | The same |
| `npm run spike:3` | Does an Omega workflow resume after SIGKILL without repeating finished steps? | Nothing extra |
| `npm run spike:4` | Do Omega's timeout and cancel stop Tirion's Claude processes too? | The same as `spike:1` |

## License

[MIT](LICENSE)
