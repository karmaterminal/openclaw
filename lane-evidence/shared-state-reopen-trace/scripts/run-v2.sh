#!/usr/bin/env bash
# run-v2.sh <iters> <label-suffix> [trees...]: catalog file alone, SSRT_ARM=1 (case 1 arms cleanup),
# SSRT_GATE_MS=20000 (case 6 waits for a detached state-DB cold open), RACE_SLOW_OPEN_MS (one-shot).
set -u
iters="$1"; sfx="$2"; shift 2
for i in $(seq 1 "$iters"); do
  for tree in "$@"; do
    SSRT_ARM=1 SSRT_GATE_MS=20000 RACE_SLOW_OPEN_MS="${RACE_SLOW_OPEN_MS:-1500}" SSRT_SUPPRESS="${SSRT_SUPPRESS:-}" \
      /tmp/ssrt-sc.moCnHA/run-focused.sh "$tree" "v2-$tree-$sfx" "$i" src/gateway/server.sessions.agent-model-catalog.test.ts &
  done
  wait
done
