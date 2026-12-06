#!/usr/bin/env bash
# replay-subshard.sh <checkout-dir> <sha-label> <cl16|plugins>
# cl16: replay compact-large-16's group core-runtime-infra-storage-state-hosted-28 (64 files) through the
#       target's own scripts/ci-run-node-test-shard.mts with the batch runner's env (CI=true), 1 worker.
# plugins: replay the whole agentic-plugins shard (vitest.plugins.config.ts) with CI=true, 1 worker.
set -uo pipefail
dir="$1"; sha="$2"; which="$3"
EVID=/tmp/classify-f5bf3e1c-evidence.E3qv08
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH"
export OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1 CI=true
unset FORCE_COLOR
umask 022
cd "$dir" || exit 2
log="$EVID/controls/subshard-$which-$sha.log"
{
  echo "START $(date -u +%FT%TZ) sha=$sha head=$(git rev-parse --short HEAD) which=$which node=$(node -v) loadavg_before=$(cut -d' ' -f1-3 /proc/loadavg)"
  t0=$(date +%s.%N)
  if [ "$which" = cl16 ]; then
    groups="[$(cat "$EVID/cl16-storage-state-hosted-28.group.json")]"
    systemd-run --user --scope -p CPUQuota=200% --quiet -- env \
      OPENCLAW_NODE_TEST_GROUPS_JSON="$groups" OPENCLAW_NODE_TEST_PLAN_CONCURRENCY=1 \
      OPENCLAW_VITEST_MAX_WORKERS=1 OPENCLAW_TEST_PROJECTS_PARALLEL=1 OPENCLAW_CI_TEST_RUNTIME_POLICY=node \
      RUNNER_ENVIRONMENT=github-hosted FROZEN_TARGET=false NODE_OPTIONS=--max-old-space-size=8192 \
      OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS=600000 \
      node --import tsx scripts/ci-run-node-test-shard.mts 2>&1
  else
    systemd-run --user --scope -p CPUQuota=200% --quiet -- env \
      OPENCLAW_VITEST_MAX_WORKERS=1 OPENCLAW_TEST_PROJECTS_PARALLEL=1 OPENCLAW_CI_TEST_RUNTIME_POLICY=node \
      RUNNER_ENVIRONMENT=github-hosted FROZEN_TARGET=false NODE_OPTIONS=--max-old-space-size=8192 \
      OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS=600000 \
      node scripts/run-vitest.mjs run --config test/vitest/vitest.plugins.config.ts --maxWorkers=1 2>&1
  fi
  rc=$?
  t1=$(date +%s.%N)
  echo "END $(date -u +%FT%TZ) rc=$rc wall=$(printf '%.1f' "$(echo "$t1 - $t0" | bc)") loadavg_after=$(cut -d' ' -f1-3 /proc/loadavg)"
} > "$log" 2>&1
sed 's/\x1b\[[0-9;]*m//g' "$log" | grep -E '^START|^END|Test Files|^\s*Tests |Duration|×|FAIL |end \(exit' | head -60
