#!/usr/bin/env bash
# Replay CI shard core-runtime-infra-storage-state-hosted-19 (compact-large-35 group; sibling that carries upstream user-turn-transcript.test.ts) through the
# target's own scripts/ci-run-node-test-shard.mts with the env the bootstrap batch runner exported
# at workflow 844e500c (tools/openclaw-local-ci-run-batch.sh:956-962, openclaw-local-ci-runner.sh:
# configure_matrix_shard_resources): groups JSON from the run's routing plan, plan concurrency 1,
# OPENCLAW_VITEST_MAX_WORKERS=4 (bundle-resources.json workers=4), runtime policy node,
# RUNNER_ENVIRONMENT=github-hosted, FROZEN_TARGET=false, NODE_OPTIONS heap 8192, Node 26.12.1,
# NO_COLOR, umask 022, inside systemd-run --scope CPUQuota=200% MemoryMax=32G.
# usage: run-shard.sh <label> <worktree>
set -uo pipefail
label=$1; wt=$2
LANE=$(cut -d= -f2 /tmp/attr-47289609667-transcript.lanedir)
OUT="$LANE/shard/$label"; mkdir -p "$OUT"
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH"
export OPENCLAW_NODE_TEST_GROUPS_JSON="$(cat "$LANE/ci/groups-infra-hosted-19.json")"
export OPENCLAW_NODE_TEST_PLAN_CONCURRENCY=1
export OPENCLAW_VITEST_MAX_WORKERS=4
export OPENCLAW_TEST_PROJECTS_PARALLEL=1
export OPENCLAW_CI_TEST_RUNTIME_POLICY=node
export OPENCLAW_VITEST_RUNTIME=node
export RUNNER_ENVIRONMENT=github-hosted
export FROZEN_TARGET=false
export CI=true
export NODE_OPTIONS=--max-old-space-size=8192
export OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS=300000
export OPENCLAW_VITEST_NO_OUTPUT_RETRY=1
export NO_COLOR=1
unset FORCE_COLOR OPENCLAW_VITEST_INCLUDE_FILE
export TMPDIR="$OUT/tmp"; mkdir -p "$TMPDIR"
cd "$wt" || exit 2
date -u +%FT%TZ > "$OUT/started-at"
rc=0
(umask 0022 && systemd-run --user --scope -q -p CPUQuota=200% -p MemoryMax=32G -- \
  node --import tsx scripts/ci-run-node-test-shard.mts) > "$OUT/shard.log" 2>&1 || rc=$?
date -u +%FT%TZ > "$OUT/completed-at"
echo "$rc" > "$OUT/rc"
sed 's/\x1B\[[0-9;?]*[[:alpha:]~]//g' "$OUT/shard.log" > "$OUT/shard.clean.log"
printf '%s rc=%s\n' "$label" "$rc" >> "$LANE/shard/summary.txt"
grep -E "^\s*(Test Files|Tests)\s" "$OUT/shard.clean.log" >> "$LANE/shard/summary.txt"
grep -E "^ (×|FAIL) " "$OUT/shard.clean.log" | head -20 >> "$LANE/shard/summary.txt"
