#!/usr/bin/env bash
# ctl-nosystemd.sh <label> <wt-name> [KEY=VAL ...] -- <test-file>
# Same as ctl.sh, but the run happens inside a user+mount namespace where an EMPTY directory is
# bind-mounted over /run/user/1000 AND over /run/systemd (the CI pod has neither a user bus nor a booted systemd: systemctl --system is-system-running reports offline), then mapped back
# to uid/gid 1000 with a nested user namespace. One CI input changed: the user runtime dir (D-Bus user bus) is absent.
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
  echo "# namespace: unshare --user --map-root-user --mount; mount --bind <empty> /run/user/1000; mount --bind <empty> /run/systemd; unshare --user --map-user=1000 --map-group=1000"
} > "$log"
start=$(date +%s)
( umask 022; systemd-run --user --scope -q -p CPUQuota=200% -- \
  unshare --user --map-root-user --mount -- bash -c "mount --bind $SCRATCH/tools/empty-run-user /run/user/1000 && mount --bind $SCRATCH/tools/empty-run-systemd /run/systemd && echo \"# /run/user/1000 entries inside ns: \$(ls -A /run/user/1000 | wc -l); /run/systemd/system exists: \$(test -d /run/systemd/system && echo yes || echo no); systemctl --system is-system-running: \$(systemctl --system is-system-running 2>&1 | tr -d \"\\n\")\" && exec unshare --user --map-user=1000 --map-group=1000 -- \"\$@\"" _ \
  env PATH="$N26:$PATH" OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1 FORCE_COLOR=0 "${extra[@]}" \
  /home/figs/.local/bin/oc-focused --worktree "$SCRATCH/wt-$wt" "$file" ) >> "$log" 2>&1
rc=$?
end=$(date +%s)
echo "# finished=$(date -u +%Y-%m-%dT%H:%M:%SZ) rc=$rc seconds=$((end-start))" >> "$log"
echo "== $label ($wt) rc=$rc $((end-start))s"
grep -E '^(VERDICT|receipt|logs:|oc-focused:|# /run/user)' "$log" | cut -c1-300
grep -E '^ × ' "$log" | sed -E 's/\x1B\[[0-9;?]*[[:alpha:]~]//g' | cut -c1-200
