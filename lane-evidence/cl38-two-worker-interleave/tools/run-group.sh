#!/usr/bin/env bash
# run-group.sh <worktree> <label> <groups.json> [EXTRA_NODE_OPTIONS]
# Replays one group of CI's compact-large-38 bundle the way the Mode-B batch runner did
# (scripts/ci-run-node-test-shard.mts with OPENCLAW_NODE_TEST_GROUPS_JSON), inside
# `systemd-run --user --scope -p CPUQuota=400% -p MemoryMax=32G` (the ARC pod's cgroup
# memory.max was 34359738368 bytes) and the live-gateway isolation wrapper (private
# /tmp/openclaw, hidden systemd/dbus). Logs and receipts go to lane-evidence/.../runs/<label>-<utc>/.
# Derived from lane-evidence/cl38-verbatim-whole-shard/tools/run-shard.sh (1-worker lane); this
# lane keeps the bundle budget OPENCLAW_VITEST_MAX_WORKERS=4 so the group pin 2 wins (min), as in CI.
set -euo pipefail
worktree=$1; label=$2; groups=$3; extra_node_options=${4:-}
# CL38B_LANE lets runs in another checkout (the upstream 7e596ee0 control worktree) record under this lane.
LANE=${CL38B_LANE:-"$worktree/lane-evidence/cl38-two-worker-interleave"}
# Vendored from the openclaw-dev plugin (0.1.27 skills/pr-drift-cure-gates/scripts): the frond-scribe clone path used by
# the first 32 runs disappeared mid-lane (clone updated 2026-12-04T04:5xZ), which made upstream runs 02+ exit 127 at exec.
ISO="$LANE/tools/run-isolated-from-live-gateways.sh"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
run_dir="$LANE/runs/${label}-${stamp}"
mkdir -p "$run_dir"
rt=$(mktemp -d "/tmp/cl38b-rt.${label}.XXXXXX")
chmod 700 "$rt"
mkdir -p "$rt/home" "$rt/xdg/cache" "$rt/xdg/config" "$rt/xdg/data" "$rt/xdg/state" "$rt/config" "$rt/t/xdg-runtime"
head_sha=$(git -C "$worktree" rev-parse HEAD)
# Vitest's results cache (node_modules/.vite/vitest/<hash>/results.json) is hardlinked across the
# sentinel's worktrees and would (a) reorder files by cached duration / failed-first instead of CI's
# size order and (b) write through the shared inode. Park the linked tree and start empty, never rm.
vite_cache="$worktree/node_modules/.vite/vitest"
if [[ -d "$vite_cache" ]]; then
  mv "$vite_cache" "${vite_cache}.pre-${stamp}"
fi
mkdir -p "$vite_cache"
{
  echo "label=$label"
  echo "worktree=$worktree"
  echo "head=$head_sha"
  echo "groups=$groups"
  echo "groups_sha256=$(sha256sum "$groups" | awk '{print $1}')"
  echo "runtime_root=$rt"
  echo "extra_node_options=${extra_node_options}"
  echo "vitest_results_cache=fresh (parked ${vite_cache}.pre-${stamp})"
  echo "scope=CPUQuota=400% MemoryMax=32G"
  echo "started_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "loadavg_start=$(cat /proc/loadavg)"
  echo "nproc=$(nproc)"
  echo "host=$(hostname) arch=$(uname -m) kernel=$(uname -r)"
  echo "git_status_before=$(git -C "$worktree" status --porcelain=v1 --untracked-files=no | wc -l) tracked changes"
} > "$run_dir/receipt.txt"
echo "run_dir=$run_dir"
echo "runtime_root=$rt"
rc=0
systemd-run --user --scope -q -p CPUQuota=400% -p MemoryMax=32G --unit="cl38b-${label}-${stamp}" -- \
  bash "$ISO" "$worktree" \
  bash "$LANE/tools/run-group-inner.sh" "$worktree" "$groups" "$rt" "$run_dir" "$extra_node_options" \
  > "$run_dir/launcher.log" 2>&1 || rc=$?
{
  echo "ended_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "loadavg_end=$(cat /proc/loadavg)"
  echo "rc=$rc"
  echo "git_status_after=$(git -C "$worktree" status --porcelain=v1 --untracked-files=no | wc -l) tracked changes"
  echo "head_after=$(git -C "$worktree" rev-parse HEAD)"
} >> "$run_dir/receipt.txt"
echo "rc=$rc"
exit "$rc"
