#!/usr/bin/env bash
# run-control.sh LABEL WORKTREE [ENV=VAL ...] : one oc-focused run of the two ui paint tests, CI-matched inputs
# (umask 022 via oc-focused, NO_COLOR=1, FORCE_COLOR unset by oc-focused, Node 26.12.1 on PATH, runtime probe via NODE_OPTIONS),
# inside systemd-run --user --scope CPUQuota=200%, single worker. Log: $EV/runs/LABEL.log
set -uo pipefail
EV=$(cat /tmp/attr-47289609667-ui.evdir)
label=$1; wt=$2; shift 2
log="$EV/runs/$label.log"
{
  echo "=== control $label ==="; echo "date=$(date -u +%FT%TZ) host=$(hostname) worktree=$wt head=$(git -C "$wt" rev-parse HEAD)"
  echo "extra-env: $*"
  echo "umask(before oc-focused)=$(umask) PATH-node=$(PATH=$HOME/.nvm/versions/node/v26.12.1/bin:$PATH command -v node)"
  systemd-run --user --scope -p CPUQuota=200% -q -- env "$@" \
    PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH" NO_COLOR=1 \
    NODE_OPTIONS="--import file://$EV/runtime-probe.mjs" \
    oc-focused --worktree "$wt" ui/src/styles/background-invalidation.node.test.ts ui/src/styles/incognito-shade.browser.test.ts
  echo "oc-focused rc=$?"
  echo "=== end $label $(date -u +%FT%TZ) ==="
} >"$log" 2>&1
grep -E '^VERDICT|^receipt|oc-focused rc=' "$log"
