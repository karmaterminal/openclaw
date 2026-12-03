#!/usr/bin/env bash
# ctl.sh <label> <wt-name: head|upstream|fork> [KEY=VAL ...] -- <test-file>
# Runs oc-focused in the named control worktree under: systemd-run CPUQuota=200%, Node 26.12.1 first on PATH,
# OPENCLAW_VITEST_RUNTIME=node, NO_COLOR=1 FORCE_COLOR=0, umask 022, single worker (oc-focused). Log → runs/<label>.txt
set -u
SCRATCH=/tmp/attr-47101179775-udLW8g
LANE=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-attr-47101179775-tooling/lane-evidence/attr-47101179775-tooling/runs
N26=/home/figs/.nvm/versions/node/v26.12.1/bin
label=$1; wt=$2; shift 2
extra=()
while (($#)); do [[ "$1" == -- ]] && { shift; break; }; extra+=("$1"); shift; done
file=$1
mkdir -p "$LANE"
log="$LANE/$label.txt"
{
  echo "# label=$label wt=$wt sha=$(git -C $SCRATCH/wt-$wt rev-parse HEAD) file=$file"
  echo "# started=$(date -u +%Y-%m-%dT%H:%M:%SZ) extra-env=${extra[*]:-<none>}"
  echo "# env: PATH=$N26:... OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1 FORCE_COLOR=0 umask=022 CPUQuota=200% maxWorkers=1"
} > "$log"
start=$(date +%s)
( umask 022; systemd-run --user --scope -q -p CPUQuota=200% -- \
  env PATH="$N26:$PATH" OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1 FORCE_COLOR=0 "${extra[@]}" \
  /home/figs/.local/bin/oc-focused --worktree "$SCRATCH/wt-$wt" "$file" ) >> "$log" 2>&1
rc=$?
end=$(date +%s)
echo "# finished=$(date -u +%Y-%m-%dT%H:%M:%SZ) rc=$rc seconds=$((end-start))" >> "$log"
echo "== $label ($wt) rc=$rc $((end-start))s"
grep -E '^(VERDICT|receipt|logs:|oc-focused:)' "$log" | cut -c1-300
grep -E '^ × ' "$log" | sed -E 's/\x1B\[[0-9;?]*[[:alpha:]~]//g' | cut -c1-200
