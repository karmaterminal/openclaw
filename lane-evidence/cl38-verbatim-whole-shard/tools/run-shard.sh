#!/usr/bin/env bash
# run-shard.sh <worktree> <label> <groups.json> [EXTRA_NODE_OPTIONS]
# Replays one Mode-B compact bundle (compact-large-38) the way the CI batch runner did, inside
# `systemd-run --user --scope -p CPUQuota=300%` and the live-gateway isolation wrapper (private
# /tmp/openclaw, hidden systemd/dbus). Logs and receipts go to lane-evidence/.../runs/<label>-<utc>/.
set -euo pipefail
worktree=$1; label=$2; groups=$3; extra_node_options=${4:-}
LANE=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-cl38-verbatim-whole-shard/lane-evidence/cl38-verbatim-whole-shard
ISO=/home/figs/flesh_beast_best_beast/source/frond-scribe/skills/pr-drift-cure-gates/run-isolated-from-live-gateways.sh
stamp=$(date -u +%Y%m%dT%H%M%SZ)
run_dir="$LANE/runs/${label}-${stamp}"
mkdir -p "$run_dir"
rt=$(mktemp -d "/tmp/cl38-rt.${label}.XXXXXX")
chmod 700 "$rt"
mkdir -p "$rt/home" "$rt/xdg/cache" "$rt/xdg/config" "$rt/xdg/data" "$rt/xdg/state" "$rt/config" "$rt/t/xdg-runtime"
head_sha=$(git -C "$worktree" rev-parse HEAD)
{
  echo "label=$label"
  echo "worktree=$worktree"
  echo "head=$head_sha"
  echo "groups=$groups"
  echo "groups_sha256=$(sha256sum "$groups" | awk '{print $1}')"
  echo "runtime_root=$rt"
  echo "extra_node_options=${extra_node_options}"
  echo "started_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "loadavg_start=$(cat /proc/loadavg)"
  echo "nproc=$(nproc)"
  echo "host=$(hostname) arch=$(uname -m) kernel=$(uname -r)"
  echo "git_status_before=$(git -C "$worktree" status --porcelain=v1 --untracked-files=no | wc -l) tracked changes"
} > "$run_dir/receipt.txt"
echo "run_dir=$run_dir"
echo "runtime_root=$rt"
rc=0
systemd-run --user --scope -q -p CPUQuota=300% --unit="cl38-${label}-${stamp}" -- \
  bash "$ISO" "$worktree" \
  bash "$LANE/tools/run-shard-inner.sh" "$worktree" "$groups" "$rt" "$run_dir" "$extra_node_options" \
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
