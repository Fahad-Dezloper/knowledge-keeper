#!/usr/bin/env bash
# The official night with chaos: runs `npm run night -- <args>`, kills the whole crew with SIGKILL at a
# random moment, and starts it again with the same arguments, until the night exits by itself.
#
#   scripts/night-with-chaos.sh --night 2026-12-22 --hours 6
#
# Settings:
#   CHAOS_KILLS   how many kills (default 1)
#   CHAOS_MIN_S   the window's start, seconds after this script starts (default 3600)
#   CHAOS_MAX_S   the window's end (default 18000)
#   CHAOS_WAIT_S  how long to wait after a kill before starting again (default 5)
#
# From the random moment until the end of the window it waits for current.json to show the write step (a
# live Tirion), and kills anyway at the end of the window. Each kill is appended to night.log as
# `ISO CHAOS <step> <item> kill -9 (pid N)` and to chaos.jsonl; the resumed night records it as a crash.
set -uo pipefail
cd "$(dirname "$0")/.."

CHAOS_KILLS="${CHAOS_KILLS:-1}"
CHAOS_MIN_S="${CHAOS_MIN_S:-3600}"
CHAOS_MAX_S="${CHAOS_MAX_S:-18000}"
CHAOS_WAIT_S="${CHAOS_WAIT_S:-5}"
RUNS="${KEEPER_RUNS_DIR:-$PWD/runs}"

NIGHT=""
previous=""
for arg in "$@"; do
  if [[ "$previous" = "--night" ]]; then NIGHT="$arg"; fi
  case "$arg" in --night=*) NIGHT="${arg#--night=}" ;; esac
  previous="$arg"
done
if [[ -z "$NIGHT" ]]; then
  echo "Usage: scripts/night-with-chaos.sh --night <name> [--hours N] [--max-items N]" >&2
  exit 1
fi
if [[ "$CHAOS_MAX_S" -lt "$CHAOS_MIN_S" ]]; then
  echo "CHAOS_MAX_S must not be below CHAOS_MIN_S" >&2
  exit 1
fi
CURRENT="$RUNS/$NIGHT/current.json"
START="$(date +%s)"
kills=0

step_is_write() {
  [[ -f "$CURRENT" ]] && node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(c.step === "write" ? 0 : 1)' "$CURRENT" 2>/dev/null
}

while true; do
  npm run --silent night -- "$@" &
  PID=$!
  if [[ "$kills" -lt "$CHAOS_KILLS" ]]; then
    span=$((CHAOS_MAX_S - CHAOS_MIN_S + 1))
    target=$((START + CHAOS_MIN_S + (RANDOM * 32768 + RANDOM) % span))
    now="$(date +%s)"
    if [[ "$target" -lt "$now" ]]; then target="$now"; fi
    echo "chaos: kill $((kills + 1)) of $CHAOS_KILLS at about $(date -r "$target" '+%H:%M:%S' 2>/dev/null || echo "$target")"
    while [[ "$(date +%s)" -lt "$target" ]] && kill -0 "$PID" 2>/dev/null; do sleep 5; done
    # Prefer a moment when Tirion is running; at the window's end, kill anyway.
    while [[ "$(date +%s)" -lt $((START + CHAOS_MAX_S)) ]] && kill -0 "$PID" 2>/dev/null && ! step_is_write; do sleep 1; done
    # A kill counts only once kill-crew found the night holding its lock: a night that is just starting has
    # not taken it yet, so keep trying while it runs.
    killed=no
    while kill -0 "$PID" 2>/dev/null; do
      if node src/night/kill-crew.ts "$RUNS" "$NIGHT" --record-chaos; then
        killed=yes
        break
      fi
      sleep 1
    done
    if [[ "$killed" = yes ]]; then
      kills=$((kills + 1))
      wait "$PID" 2>/dev/null
      sleep "$CHAOS_WAIT_S"
      continue
    fi
  fi
  wait "$PID"
  code=$?
  echo "chaos: the night exited by itself with code $code after $kills kills"
  exit "$code"
done
