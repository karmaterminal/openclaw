#!/usr/bin/env bash
# ctl.sh <label> <wt-name: head|upstream|fork> [KEY=VAL ...] -- <test-file>
# Runs oc-focused in the named control worktree under: systemd-run CPUQuota=200%, Node 26.12.1 first on PATH,
# OPENCLAW_VITEST_RUNTIME=node, NO_COLOR=1 FORCE_COLOR=0, umask 022, single worker (oc-focused). Log → runs/<label>.txt
set -u
SCRATCH=/tmp/attr-47101179775-udLW8g
LANE=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-attr-47101179775-tooling/lane-evidence/attr-47101179775-tooling/runs
N26=/home/figs/.nvm/versions/node/v26.12.1/bin
# CTL_PATH_PREFIX overrides the Node dir put first on PATH; CTL_SCOPE_PROPS adds systemd scope properties (e.g. "-p MemoryMax=900M").
NODE_PREFIX=${CTL_PATH_PREFIX:-$N26}
read -r -a SCOPE_PROPS <<<"${CTL_SCOPE_PROPS:-}"
label=$1; wt=$2; shift 2
# wt may be a name under $SCRATCH (head|upstream|fork) or an absolute worktree path.
if [[ "$wt" == /* ]]; then WT_DIR=$wt; else WT_DIR=$SCRATCH/wt-$wt; fi
extra=()
while (($#)); do [[ "$1" == -- ]] && { shift; break; }; extra+=("$1"); shift; done
file=$1
mkdir -p "$LANE"
log="$LANE/$label.txt"
{
  echo "# label=$label wt=$wt sha=$(git -C "$WT_DIR" rev-parse HEAD) wt_dir=$WT_DIR file=$file"
  echo "# started=$(date -u +%Y-%m-%dT%H:%M:%SZ) extra-env=${extra[*]:-<none>}"
  echo "# env: PATH=$NODE_PREFIX:... OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1 FORCE_COLOR=0 umask=022 CPUQuota=200% ${SCOPE_PROPS[*]:-} maxWorkers=1"
} > "$log"
start=$(date +%s)
( umask 022; systemd-run --user --scope -q -p CPUQuota=200% -p MemoryAccounting=yes "${SCOPE_PROPS[@]}" -- \
  bash -c 'c=$(cut -d: -f3 /proc/self/cgroup); env PATH="$0:$PATH" OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1 FORCE_COLOR=0 "${@:3}" /home/figs/.local/bin/oc-focused --worktree "$1" "$2"; rc=$?; echo "# cgroup=$c memory.max=$(cat /sys/fs/cgroup$c/memory.max) memory.peak=$(cat /sys/fs/cgroup$c/memory.peak) memory.events=$(tr "\n" " " < /sys/fs/cgroup$c/memory.events)"; exit $rc' \
  "$NODE_PREFIX" "$WT_DIR" "$file" "${extra[@]}" ) >> "$log" 2>&1
rc=$?
end=$(date +%s)
echo "# finished=$(date -u +%Y-%m-%dT%H:%M:%SZ) rc=$rc seconds=$((end-start))" >> "$log"
echo "== $label ($wt) rc=$rc $((end-start))s"
grep -E '^(VERDICT|receipt|logs:|oc-focused:|# cgroup=)' "$log" | cut -c1-300
grep -E '^ × ' "$log" | sed -E 's/\x1B\[[0-9;?]*[[:alpha:]~]//g' | cut -c1-200
