#!/usr/bin/env bash
# attr-47289609667-custody: replay CI shard compact-large-15 (local-batch-059 of run 47289609667) through the
# target's own scripts/ci-run-node-test-shard.mts with the env the bootstrap batch runner exported at
# workflow 844e500c (tools/openclaw-local-ci-run-batch.sh / openclaw-local-ci-runner.sh
# configure_matrix_shard_resources): groups JSON = the shard's 4 groups from the run's routing plan
# (matrix-self-hosted.json include[24].shards[0].groups), plan concurrency 1, OPENCLAW_VITEST_MAX_WORKERS=4
# (bundle-resources.json workers=4; group 1 carries its own env OPENCLAW_VITEST_MAX_WORKERS=2), runtime policy node,
# RUNNER_ENVIRONMENT=github-hosted, FROZEN_TARGET=false, NODE_OPTIONS heap 8192, Node 26.12.1, NO_COLOR, umask 022,
# inside systemd-run --user --scope CPUQuota=200% MemoryMax=32G (CI pod: 8 cpu request, memory.max 32 GiB).
# usage: run-shard.sh <label> <worktree> [groups-json-file]
set -uo pipefail
label=$1; wt=$2; groups=${3:-}
LANE=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-attr-47289609667-custody/lane-evidence/attr-47289609667-custody
OUT="$LANE/controls/shard/$label"; mkdir -p "$OUT"
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH"
export OPENCLAW_NODE_TEST_GROUPS_JSON="$(cat "${groups:-$LANE/ci/groups-compact-large-15.json}")"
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
printf 'head=%s\n' "$(git rev-parse HEAD)" > "$OUT/head"
date -u +%FT%TZ > "$OUT/started-at"; cut -d' ' -f1-3 /proc/loadavg > "$OUT/loadavg-start"
rc=0
(umask 0022 && systemd-run --user --scope -q -p CPUQuota=200% -p MemoryMax=32G -- \
  node --import tsx scripts/ci-run-node-test-shard.mts) > "$OUT/shard.log" 2>&1 || rc=$?
date -u +%FT%TZ > "$OUT/completed-at"; cut -d' ' -f1-3 /proc/loadavg > "$OUT/loadavg-end"
echo "$rc" > "$OUT/rc"
sed 's/\x1B\[[0-9;?]*[[:alpha:]~]//g' "$OUT/shard.log" > "$OUT/shard.clean.log"
{
  printf '%s head=%s rc=%s\n' "$label" "$(git rev-parse HEAD)" "$rc"
  grep -E "^\s*(\[shard:[^]]+\] )?\s*(Test Files|Tests)\s" "$OUT/shard.clean.log"
  grep -E "(^| )(×|FAIL) " "$OUT/shard.clean.log" | head -20
} >> "$LANE/controls/shard/summary.txt"
echo SHARD-DONE > "$OUT/DONE"
