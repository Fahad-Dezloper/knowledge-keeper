#!/usr/bin/env bash
# The pull-the-plug test: a fake night is killed with SIGKILL while the fake Tirion is writing, started
# again with the same command, and then checked: no action, outside call or finished step ran twice.
#
#   scripts/pull-the-plug.sh
#
# Uses a fresh runs folder under $TMPDIR and KEEPER_FAKES=1: no network, no model, no target clone.
set -euo pipefail
cd "$(dirname "$0")/.."

TMP="$(mktemp -d "${TMPDIR:-/tmp}/kk-plug.XXXXXX")"
export KEEPER_FAKES=1
export KEEPER_RUNS_DIR="$TMP/runs"
export KEEPER_FAKE_TIRION_MS="${KEEPER_FAKE_TIRION_MS:-4000}"
export NODE_NO_WARNINGS=1
NIGHT=plug
NIGHT_ARGS=(--night "$NIGHT" --hours 0.1 --max-items 2)
CURRENT="$KEEPER_RUNS_DIR/$NIGHT/current.json"

step_is_write() {
  [[ -f "$CURRENT" ]] && node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(c.step === "write" ? 0 : 1)' "$CURRENT" 2>/dev/null
}

echo "pull-the-plug: runs in $KEEPER_RUNS_DIR"
npm run --silent night -- "${NIGHT_ARGS[@]}" >"$TMP/first.out" 2>&1 &
FIRST=$!

reached=no
for _ in $(seq 1 1200); do
  if step_is_write; then
    reached=yes
    break
  fi
  if ! kill -0 "$FIRST" 2>/dev/null; then break; fi
  sleep 0.1
done
if [[ "$reached" != yes ]]; then
  echo "FAIL: the night never reached the write step" >&2
  tail -20 "$TMP/first.out" >&2
  exit 1
fi

node src/night/kill-crew.ts "$KEEPER_RUNS_DIR" "$NIGHT"
wait "$FIRST" || true

echo "pull-the-plug: starting the same command again"
if ! npm run --silent night -- "${NIGHT_ARGS[@]}" >"$TMP/second.out" 2>&1; then
  echo "FAIL: the resumed night did not finish cleanly" >&2
  tail -20 "$TMP/second.out" >&2
  exit 1
fi

if ! node src/night/check-repeats.ts "$KEEPER_RUNS_DIR" "$NIGHT"; then
  echo "FAIL: something ran twice; everything is kept in $TMP" >&2
  exit 1
fi
grep -E "RESUME skipped finished steps|CRASH|SUMMARY" "$KEEPER_RUNS_DIR/$NIGHT/night.log" || true
echo "PASS: pull-the-plug"
rm -rf "$TMP"
