#!/usr/bin/env bash
# Runs inside the CPU scope and the isolation namespace. Mirrors openclaw-bootstrap
# tools/openclaw-local-ci-run-batch.sh @844e500c (compact-bundle branch) and
# tools/openclaw-local-ci-runner.sh (configure_matrix_shard_resources), with the workorder's
# overrides: umask 022, NO_COLOR=1 FORCE_COLOR=0, Node v26.12.1, OPENCLAW_VITEST_MAX_WORKERS=1.
set -uo pipefail
worktree=$1; groups=$2; rt=$3; run_dir=$4; extra_node_options=${5:-}
umask 022
export PATH="/home/figs/.nvm/versions/node/v26.12.1/bin:$PATH"
unset OPENCLAW_STATE_DIR OPENCLAW_PROFILE FORCE_COLOR NO_COLOR OPENCLAW_VITEST_INCLUDE_FILE NODE_OPTIONS
for k in "${!KUBERNETES_@}"; do unset -v "$k"; done
export CI=true GITHUB_ACTIONS=true RUNNER_ENVIRONMENT=github-hosted FROZEN_TARGET=false
export NO_COLOR=1 FORCE_COLOR=0
export HOME="$rt/home" OPENCLAW_HOME="$rt/home" USERPROFILE="$rt/home"
export XDG_CACHE_HOME="$rt/xdg/cache" XDG_CONFIG_HOME="$rt/xdg/config" XDG_DATA_HOME="$rt/xdg/data" XDG_STATE_HOME="$rt/xdg/state"
export XDG_RUNTIME_DIR="$rt/t/xdg-runtime"
export OPENCLAW_CONFIG_PATH="$rt/config/openclaw.json"
export GITHUB_WORKSPACE="$worktree"
export TMPDIR="$rt/t" TMP="$rt/t" TEMP="$rt/t" RUNNER_TEMP="$rt/t"
export OPENCLAW_TMP_DIR="$rt/openclaw-tmp"
export OPENCLAW_CI_MODE=test-shard
export OPENCLAW_CI_RESULTS_DIR="$run_dir"
export OPENCLAW_NODE_TEST_CONFIGS_JSON='["test/vitest/vitest.auto-reply-reply.config.ts","test/vitest/vitest.gateway-server.config.ts","test/vitest/vitest.commands-light.config.ts","test/vitest/vitest.daemon.config.ts"]'
export OPENCLAW_NODE_TEST_INCLUDE_PATTERNS_JSON=null
export OPENCLAW_VITEST_SHARD_NAME=compact-large-38
export OPENCLAW_CI_SHARD_KIND=node-core OPENCLAW_CI_SHARD_GROUP=node-core
export OPENCLAW_LOCAL_CI_PREINSTALLED_DEPS=1
OPENCLAW_NODE_TEST_GROUPS_JSON=$(cat "$groups"); export OPENCLAW_NODE_TEST_GROUPS_JSON
export OPENCLAW_NODE_TEST_PLAN_CONCURRENCY=1
export OPENCLAW_VITEST_MAX_WORKERS=1
export OPENCLAW_TEST_PROJECTS_PARALLEL=1
export OPENCLAW_CI_TEST_RUNTIME_POLICY=node
export OPENCLAW_VITEST_RUNTIME=node
export NODE_OPTIONS="--max-old-space-size=8192${extra_node_options:+ $extra_node_options}"
export OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS=300000
export OPENCLAW_VITEST_NO_OUTPUT_RETRY=1
cd "$worktree" || exit 2
rm -rf dist/extensions dist-runtime/extensions
{
  echo "=== ENV user=$(id -un) uid=$(id -u) arch=$(uname -m) cpus=$(nproc) umask=$(umask) ==="
  echo "node=$(node -v) execPath=$(command -v node)"
  echo "pwd=$PWD head=$(git rev-parse HEAD)"
  echo "iso: /tmp/openclaw -> $(stat -c '%U %a %F' /tmp/openclaw 2>&1); systemd: $(systemctl --user is-system-running 2>&1 | head -1)"
  env | grep -E '^(CI|GITHUB_ACTIONS|RUNNER_ENVIRONMENT|FROZEN_TARGET|NO_COLOR|FORCE_COLOR|HOME|OPENCLAW_[A-Z_]*|NODE_OPTIONS|TMPDIR|XDG_[A-Z_]*|PATH)=' | grep -v '^OPENCLAW_NODE_TEST_GROUPS_JSON=' | sort
  echo "OPENCLAW_NODE_TEST_GROUPS_JSON=<${#OPENCLAW_NODE_TEST_GROUPS_JSON} bytes, sha256 $(printf '%s' "$OPENCLAW_NODE_TEST_GROUPS_JSON" | sha256sum | awk '{print $1}')>"
  echo "=== GATE: test shard (compact-large-38) ==="
} > "$run_dir/env.txt"
cat "$run_dir/env.txt"
# Process sampler: inside the pid namespace only this run's processes exist. Every 60 s record
# the executables so the worker runtime (Node vs Bun) and the concurrency are visible.
(
  while sleep 60; do
    { echo "--- $(date -u +%H:%M:%SZ) loadavg=$(cat /proc/loadavg)"; ps -eo pid,ppid,pcpu,rss,etimes,comm,args --sort=pid | cut -c1-220; } >> "$run_dir/process-samples.txt" 2>&1
  done
) &
sampler=$!
start=$(date +%s)
node --import ./scripts/tsx.mjs scripts/ci-run-node-test-shard.mts > "$run_dir/ci-output.log" 2>&1
rc=$?
end=$(date +%s)
kill "$sampler" 2>/dev/null
echo "=== RESULT rc=$rc seconds=$((end-start)) ===" | tee -a "$run_dir/ci-output.log"
exit "$rc"
