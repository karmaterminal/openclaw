#!/usr/bin/env bash
# run-control-scope.sh <worktree> <label> <scope-props> <test-file> [K=V ...]
# Same as run-control.sh, but the systemd scope carries extra properties (one CI input, e.g. MemoryMax=32G)
# and PATH/env can be overridden via K=V. Logs under runs/<label>/<slug>.log.
set -uo pipefail
wt=$1; label=$2; props=$3; file=$4; shift 4
lane=$(cd "$(dirname "$0")/.." && pwd)
slug=$(printf '%s' "$file" | tr '/' '_')
mkdir -p "$lane/runs/$label"
log="$lane/runs/$label/$slug.log"
umask 022
export NO_COLOR=1 FORCE_COLOR=0 OPENCLAW_VITEST_RUNTIME=node
export PATH="/home/figs/.nvm/versions/node/v26.12.1/bin:$PATH"
unset TMPDIR
for kv in "$@"; do export "$kv"; done
read -r -a prop_args <<<"$props"
scope_args=(-p CPUQuota=200%)
for p in "${prop_args[@]}"; do [ -n "$p" ] && scope_args+=(-p "$p"); done
{
  echo "=== control label=$label worktree=$wt head=$(git -C "$wt" rev-parse HEAD) file=$file"
  echo "=== host=$(hostname) arch=$(uname -m) node=$(node --version) umask=$(umask) date=$(date -u +%FT%TZ)"
  echo "=== scope props: ${scope_args[*]}"
  echo "=== extra env: $*"
  systemd-run --user --scope "${scope_args[@]}" --quiet -- \
    /home/figs/.local/bin/oc-focused --worktree "$wt" \
      --link-deps-from /home/figs/flesh_beast_best_beast/source/deps-sentinels/upstream-7e596ee0 "$file"
  echo "=== oc-focused rc=$?"
} 2>&1 | tee "$log" | grep -E '^(=== |VERDICT|receipt|config|failing-tests:| × |oc-focused:)'
echo "log: $log"
