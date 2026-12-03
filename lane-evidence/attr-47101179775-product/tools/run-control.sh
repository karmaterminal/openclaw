#!/usr/bin/env bash
# run-control.sh <worktree> <label> <test-file> [extra env assignments as K=V ...]
# CI-matching inputs: umask 022, no forced color, Node 26.12.1 (nvm) on PATH, OPENCLAW_VITEST_RUNTIME=node,
# single worker (oc-focused), CPUQuota=200% scope. Log kept under lane-evidence/.../runs/<label>/<slug>.log
set -uo pipefail
wt=$1; label=$2; file=$3; shift 3
lane=$(cd "$(dirname "$0")/.." && pwd)
slug=$(printf '%s' "$file" | tr '/' '_')
mkdir -p "$lane/runs/$label"
log="$lane/runs/$label/$slug.log"
umask 022
export NO_COLOR=1 FORCE_COLOR=0 OPENCLAW_VITEST_RUNTIME=node
export PATH="/home/figs/.nvm/versions/node/v26.12.1/bin:$PATH"
unset TMPDIR
for kv in "$@"; do export "$kv"; done
{
  echo "=== control label=$label worktree=$wt head=$(git -C "$wt" rev-parse HEAD) file=$file"
  echo "=== host=$(hostname) arch=$(uname -m) node=$(node --version) umask=$(umask) date=$(date -u +%FT%TZ)"
  echo "=== extra env: $*"
  systemd-run --user --scope -p CPUQuota=200% --quiet -- \
    /home/figs/.local/bin/oc-focused --worktree "$wt" \
      --link-deps-from /home/figs/flesh_beast_best_beast/source/deps-sentinels/upstream-7e596ee0 "$file"
  echo "=== oc-focused rc=$?"
} 2>&1 | tee "$log" | grep -E '^(=== |VERDICT|receipt|planner|config|failing-tests:| × |pnpm-lock|linked node_modules|oc-focused:)' 
echo "log: $log"
