#!/usr/bin/env bash
# run-shard.sh TREE LABEL RESULTS_DIR [INCLUDE_PATTERNS_JSON]
#
# Replays Mode-B run 47289609667's `compact-small-dist-2` shard the way
# karmaterminal/openclaw-bootstrap@844e500c launches it:
#   tools/openclaw-local-ci-run-batch.sh run_one_shard()  -> isolated HOME/XDG/TMPDIR, GITHUB_*/KUBERNETES_* unset,
#                                                             compact-bundle env (groups, plan concurrency, workers=4)
#   tools/openclaw-local-ci-runner.sh run_test_shard()    -> configure_matrix_shard_resources (NODE_OPTIONS heap 8192,
#                                                             no-output timeout), restore_upstream_plugin_discovery,
#                                                             `node --import tsx scripts/ci-run-node-test-shard.mts`
# The group JSON is the target's own createNodeTestShardBundles() output for compact-small-dist-2
# (identical at 16d33a13 and 7e596ee0; see bundle-plan.*.json), projected the way compact-plan.mjs
# projectBundleGroup() does. An optional include list narrows the group exactly as a CI include list would
# (OPENCLAW_VITEST_INCLUDE_FILE written by the shard runner).
set -uo pipefail
TREE=$1; LABEL=$2; RESULTS=$3; INCLUDE_JSON=${4:-null}
NODE_DIR=/home/figs/.nvm/versions/node/v26.12.1/bin
[ -x "$NODE_DIR/node" ] || { echo "node 26.12.1 missing"; exit 90; }
[ -f "$TREE/package.json" ] && [ -f "$TREE/scripts/ci-run-node-test-shard.mts" ] || { echo "not an openclaw tree: $TREE"; exit 91; }
umask 022
mkdir -p "$RESULTS"
SHA=$(git -C "$TREE" rev-parse HEAD)
# CI: /tmp/oc<digest>/.oc-ci-tmp/sXXX with a one-letter TMPDIR `t` (sun_path budget)
OC_PARENT=$(mktemp -d /tmp/ocXXXXXX) && chmod 700 "$OC_PARENT" && mkdir -p "$OC_PARENT/.oc-ci-tmp" && chmod 700 "$OC_PARENT/.oc-ci-tmp"
rr=$(mktemp -d "$OC_PARENT/.oc-ci-tmp/sXXX")
mkdir -p "$rr/home" "$rr/config" "$rr/xdg/cache" "$rr/xdg/config" "$rr/xdg/data" "$rr/xdg/state" "$rr/t/xdg-runtime"
chmod 700 "$rr" "$rr/home" "$rr/t" "$rr/t/xdg-runtime"
for v in "${!GITHUB_@}"; do unset -v "$v"; done
for v in "${!KUBERNETES_@}"; do unset -v "$v"; done
unset -v OPENCLAW_STATE_DIR OPENCLAW_PROFILE
export PATH="$NODE_DIR:$PATH"
export HOME="$rr/home" OPENCLAW_HOME="$rr/home" USERPROFILE="$rr/home"
export XDG_CACHE_HOME="$rr/xdg/cache" XDG_CONFIG_HOME="$rr/xdg/config" XDG_DATA_HOME="$rr/xdg/data" XDG_STATE_HOME="$rr/xdg/state" XDG_RUNTIME_DIR="$rr/t/xdg-runtime"
export OPENCLAW_CONFIG_PATH="$rr/config/openclaw.json" GITHUB_WORKSPACE="$TREE"
export TMPDIR="$rr/t" TMP="$rr/t" TEMP="$rr/t" RUNNER_TEMP="$rr/t" OPENCLAW_TMP_DIR="$rr/openclaw-tmp"
export CI=true NO_COLOR=1 FORCE_COLOR=0 LC_ALL=C
export OPENCLAW_CI_MODE=test-shard OPENCLAW_CI_NODE_VERSION=26.12.1 OPENCLAW_CI_RESULTS_DIR="$RESULTS"
export OPENCLAW_CI_REPO=karmaterminal/openclaw OPENCLAW_CI_REF= OPENCLAW_CI_SHA="$SHA"
export OPENCLAW_NODE_TEST_CONFIGS_JSON='["test/vitest/vitest.tui-pty.config.ts"]' OPENCLAW_NODE_TEST_INCLUDE_PATTERNS_JSON=null
export OPENCLAW_VITEST_SHARD_NAME=compact-small-dist-2 OPENCLAW_CI_SHARD_KIND=node-dist OPENCLAW_CI_SHARD_GROUP=node-dist
export OPENCLAW_LOCAL_CI_PREINSTALLED_DEPS=1
GROUPS_JSON=$(INCLUDE_JSON="$INCLUDE_JSON" node -e '
  const include = JSON.parse(process.env.INCLUDE_JSON);
  process.stdout.write(JSON.stringify([{
    configs: ["test/vitest/vitest.tui-pty.config.ts"],
    env: { OPENCLAW_TUI_PTY_INCLUDE_LOCAL: "1", OPENCLAW_TUI_PTY_USE_BUILT_CLI: "1", OPENCLAW_VITEST_MAX_WORKERS: "2" },
    includePatterns: include,
    shard_name: "core-runtime-tui-pty",
  }]));')
export OPENCLAW_NODE_TEST_GROUPS_JSON="$GROUPS_JSON" OPENCLAW_NODE_TEST_PLAN_CONCURRENCY=1 OPENCLAW_VITEST_MAX_WORKERS=4
export OPENCLAW_TEST_PROJECTS_PARALLEL=1 OPENCLAW_CI_TEST_RUNTIME_POLICY=node RUNNER_ENVIRONMENT=github-hosted FROZEN_TARGET=false
# runner.sh: pnpm never reconciles; configure_matrix_shard_resources (187 GB host -> 8192 cap)
export PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false pnpm_config_verify_deps_before_run=false
export NODE_OPTIONS="--max-old-space-size=8192" OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS=300000 OPENCLAW_VITEST_NO_OUTPUT_RETRY=1
cd "$TREE" || exit 92
# runner.sh restore_upstream_plugin_discovery
rm -rf dist/extensions dist-runtime/extensions
{
  echo "label=$LABEL"; echo "sha=$SHA"; echo "tree=$TREE"; echo "node=$(node --version)"; echo "runtime_root=$rr"
  echo "umask=$(umask)"; echo "include=$INCLUDE_JSON"; echo "groups=$GROUPS_JSON"
  echo "cgroup=$(cat /proc/self/cgroup)"; echo "cpu_quota=$(cat /sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/cpu.max 2>/dev/null)"
  echo "started_at=$(date -u +%FT%TZ)"; echo "loadavg_before=$(cat /proc/loadavg)"
} > "$RESULTS/meta.txt"
start=$(date +%s)
node --import tsx scripts/ci-run-node-test-shard.mts > "$RESULTS/shard.log" 2>&1
rc=$?
end=$(date +%s)
{
  echo "rc=$rc"; echo "seconds=$((end-start))"; echo "ended_at=$(date -u +%FT%TZ)"; echo "loadavg_after=$(cat /proc/loadavg)"
} >> "$RESULTS/meta.txt"
sed -e 's/\x1b\[[0-9;]*m//g' "$RESULTS/shard.log" | grep -aE '^\[shard:core-runtime-tui-pty\] +(✓|×|↓) |Test Files|Tests  |Duration|→ |\[shard:core-runtime-tui-pty\] (begin|end)|shard:resources|FAIL ' > "$RESULTS/tests.txt"
echo "$LABEL rc=$rc seconds=$((end-start)) loadavg_before=$(grep loadavg_before "$RESULTS/meta.txt" | cut -d= -f2) loadavg_after=$(cat /proc/loadavg)"
exit $rc
