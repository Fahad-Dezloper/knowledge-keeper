# Findings: the riskiest assumptions

Measured on Dec 21, 2026 (IST) on one Mac. These results hold for these versions and this kind of sign-in only.

| | Version |
|---|---|
| macOS | 27.0.1, Apple silicon |
| Node | 22.20.0 |
| `@future-agi/omega-core`, `-sdk`, `-memory` | 1.7.0 (reference: tag `v1.7.0`, commit `aac65bdb`) |
| Tirion | 0.5.0.983, signed in through Claude Code 2.1.353 on a Claude Max plan |

| Question | Verdict |
|---|---|
| 1. Does Tirion run inside Omega's `LocalSandbox` with its saved sign-in? | **Yes, with conditions.** It needs read access to the macOS Keychain folder, and Tirion's own shell sandbox does not work there |
| 2. Does `--session-id <our id> --resume-existing` accept our id and continue after a kill? | **Yes.** Our id is an alias; Tirion still reports its own `sess_` id |
| 3. Does an Omega workflow resume after SIGKILL without repeating finished steps? | **Yes** |
| 4. When Omega times out or cancels a Tirion call, do its Claude processes stop too? | **Yes**, within half a second, because Tirion stops them itself |

## What this changes for the crew

1. **Never trust Tirion's exit code alone.** One setup made every edit fail, yet Tirion exited 0 with `exit_classification: "success"`. The Gatekeeper must look at the changed files.
2. **Kill the whole process tree, or wait for it.** If only the crew dies, Tirion keeps running and keeps editing files. On restart, find that process first.
3. **Save both ids.** Our id is enough to resume. Tirion's `sess_` id is what its result file and saved records use.
4. **Treat a missing or incomplete result file as "unknown", not "failed".**
5. **Tirion's shell commands run with Omega's limits only.** See "Tirion's own sandbox is off" below. Decide whether that is acceptable before the Scribe runs on real work.
6. **Record the model used.** Tirion's model routing moved some runs from `claude-opus-5-5` to `claude-haiku-5-5`. `effective_model` in the result file shows it.

## Spike 1: Tirion inside Omega

`npm run spike:1` starts this through `SubagentSupervisor`, `createShellSubagentProfile` and `LocalSandbox`, in a new git repo each time:

```sh
tirion --prompt - --format result-json --result-file tirion-result.json \
  --max-model-requests 12 --timeout 240 --no-subagents
```

The task goes in on stdin only, because Omega writes it there and Tirion would add piped stdin to a `--prompt` text. The sandbox uses `inheritEnv: false` and `confineShell: "required"`. Omega's default is `"off"`, which limits no writes and would have proved nothing.

A run passes only if Tirion exits 0, the result file parses, Omega reports confinement as enforced, and `hello.txt` is the only change and has the right content.

### Smallest set found

| Kind | Entry | What happens without it |
|---|---|---|
| Variable | `HOME` | `could not resolve a durable tirion home` |
| Variable | `USER` | `This Claude plan is unavailable` |
| Writable | `~/.tirion/workspaces` | `could not create ~/.tirion/workspaces/...` |
| Writable | `~/.tirion/cache/global/claude-code` | Tirion fails before any tool call |
| Writable | `~/Library/Application Support/Tirion/runtime/file-mutation-leases-v1` | Every edit fails, **but the exit code is 0** |
| Readable | `~/Library/Keychains` | `This Claude plan is unavailable` |

This set passed twice. Removing any one entry failed, once each. Omega also sets a private temp folder and a few variables of its own. The repo itself is writable.

- `PATH` was not needed to create a file. Running the target's tests will probably need it.
- `~/.claude`, `~/.claude.json` and the rest of `~/.tirion` (including `auth` and `config`) did not need to be writable. Tirion prints a telemetry warning and carries on.

### The Keychain exception

You asked for variables and writable paths. Those alone are not enough: Omega blocks reads of `~/Library/Keychains` on purpose, and the Claude sign-in is stored there. The spike opens it with Omega's own setting, `kernelReadableProtectedPaths`. Writes to it stay blocked.

This is a real loosening. Anything Tirion starts can then read the Keychain files, which are encrypted, and ask macOS for items in them. Allowing only `login.keychain-db` did not work. An API key for the night run might avoid the exception; that was not tested.

### Tirion's own sandbox is off inside Omega's

macOS refused to start Tirion's sandbox inside Omega's (`probe exited with code 71`). Asked to run one shell command, Tirion ran it **without its own sandbox** and set `sandbox_degraded: true`. Omega's limits still apply: writes stay in the allowed paths and known secret folders stay unreadable, except the Keychain. But other files can be read, and the spike's sandbox does not limit the network.

Two options to test next: `--shell-sandbox external`, which tells Tirion that the caller does the confining, and Omega's network policy.

### What failed on the way

| Attempt | Result |
|---|---|
| No extra writable paths | Failed: could not create its workspace folder |
| `~/.tirion` writable, with and without `USER` | Failed: plan unavailable |
| Also `~/.claude`, `~/.claude.json`, with and without `USER` | Failed |
| Also `~/.local/state/claude` and `/private/tmp`, with and without `USER` | Failed, so writes were not the cause |
| No sandbox, `HOME` and `PATH` only | Failed: plan unavailable |
| No sandbox, `HOME`, `PATH` and `USER` | Worked, so `USER` is needed everywhere |
| `claude auth status` with writes blocked but no read rules | Signed in, which pointed to Omega's read rules |
| `login.keychain-db` readable | Failed: plan unavailable |
| `~/Library/Keychains` readable, `~/.tirion` writable | Signed in, but both edit tools failed and the exit code was 0 |
| `~/.tirion/workspaces` in place of all of `~/.tirion` | Failed until `~/.tirion/cache/global/claude-code` was added |

In the first two attempts our script printed `confined=undefined` because it read the wrong field of Omega's report. The kernel log shows confinement was on, and the field was fixed before the later runs.

## Spike 2: our own session id

`npm run spike:2` runs the same setup with `--session-id keeper-spike-<uuid> --resume-existing`. Tirion reads a random text from `marker.txt`, then writes six files one by one. The script kills it once `step-2.txt` exists, deletes `marker.txt`, and runs the identical command again. A last question asks for the random text, which by then exists only in the conversation.

| | Everything killed | Only the crew process killed |
|---|---|---|
| Still running afterwards | Nothing | Tirion and its Claude processes |
| Same command, straight away | Continued: wrote steps 3 to 6 | Refused: `Session sess_... runs in another Tirion process` |
| After the leftover process ended | Not needed | It had finished all six files. The same command then continued the session |
| Remembered the random text | Yes | Yes |
| Saved sessions at the end | One, the killed one | One, the killed one |

- **Our id was accepted**, so the `--resume` fallback was not needed and was not tested.
- Tirion's record of the killed session was already on disk, with its three finished tool calls.
- Tirion, `caffeinate` and `claude` each run in their own process group, so killing one group is not enough. The spike kills every process in the tree.

**First run marked as failed.** Our script expected Tirion to report our id back. It reports its own `sess_` id and stores ours as an alias. Both sessions had in fact continued. The check now compares Tirion's saved sessions from before and after the kill, and the second full run passed.

## Spike 3: crash-safe workflow

`npm run spike:3` runs four tool steps. Each `workflow.checkpointed` event is written to a temp file, flushed and renamed before the next step starts. Step 3 hangs, the process gets SIGKILL, and a new process resumes from the file.

| Step | Started in first process (pid 32909) | Started in second process (pid 32917) |
|---|---|---|
| 1 | once | no |
| 2 | once | no |
| 3 | once, killed | once, finished |
| 4 | no | once |

The saved checkpoint said `next: step_3`. No model is used, and the same check runs in `npm test`.

Omega warns `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`: without a tool journal, the step that was running starts again. SPEC section 4 expects that, and it is why each outside action must check the real world first. The spike covers a killed process, not a power cut.

## Spike 4: timeout and cancel

`npm run spike:4` stops a real Tirion in the middle of its work in four ways. It lists the processes it saw that are still alive at three points: when Omega reports the end, 10 seconds later, and after `sandbox.dispose()`. The first two matter most, because `dispose()` hunts for leftovers itself and would hide a problem.

| How it was stopped | Omega reported | After | Still alive, at all three points |
|---|---|---|---|
| Omega's 12-second timeout | `timed_out` | 429 ms | None |
| `supervisor.cancel()` while writing files | `cancelled` | 261 ms | None |
| `supervisor.cancel()` while a shell command ran | `cancelled` | 258 ms | None |
| SIGKILL of Tirion alone while writing files | `failed` | 7 ms | None |

No file appeared after the reported end. An earlier run of the first two cases gave the same answer (372 and 248 ms).

- Omega signals only Tirion's process group, and the Claude processes are in other groups. They stop because Tirion shuts them down when it gets SIGTERM. It then writes a complete result file with exit code 143 and `exit_classification: "cancelled"`.
- The last case is what Omega does 1.5 seconds later if Tirion ignores SIGTERM. The Claude processes then ended by themselves, and no result file was written. This was run once, without a shell command in progress.
- **The process registry is still needed**, for the case in spike 2 where only the crew dies. It also checks after every timeout, so the crew does not depend on Tirion cleaning up.
- A marker variable set by us is visible on `tirion` only. Claude processes and shell commands did not show it. So the registry must also record the process tree while Tirion runs.

## Not tested

- A sign-in that expires during the night. Keychain writes are blocked, so a refreshed sign-in might not be saved.
- Tirion running the target's tests, real time and cost per item, and any other machine.

## Left behind

Tirion keeps a small folder for each throwaway repo under `~/.tirion/workspaces/kk-*`. There were 41 after these runs. They are outside this repo and were not deleted.
