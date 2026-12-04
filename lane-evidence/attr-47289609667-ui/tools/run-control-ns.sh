#!/usr/bin/env bash
# run-control-ns.sh LABEL WORKTREE : same inputs as run-control.sh (Node 26.12.1 on PATH, NO_COLOR=1, FORCE_COLOR unset + umask 0022
# by oc-focused, runtime probe via NODE_OPTIONS, systemd-run CPUQuota=200%, 1 worker) but inside a user+mount namespace where every
# Chromium candidate the resolver knows is hidden and NO env override is set:
#   /usr/bin/chromium-browser -> /dev/null bind (exists, not runnable), /snap/bin -> empty dir, $HOME/.cache/ms-playwright -> empty dir;
#   /usr/bin/chromium, /usr/bin/google-chrome, /usr/bin/google-chrome-stable do not exist on ronan.
# Drops back to uid 1000 (nested unshare) so ownership/umask match the plain controls. Positional args carry paths into the namespace.
set -uo pipefail
EV=$(cat /tmp/attr-47289609667-ui.evdir); label=$1; wt=$2
log="$EV/runs/$label.log"
{
  echo "=== control $label (mount-namespace, browsers hidden, no env override) ==="; echo "date=$(date -u +%FT%TZ) host=$(hostname) worktree=$wt head=$(git -C "$wt" rev-parse HEAD)"
  systemd-run --user --scope -p CPUQuota=200% -q -- unshare --user --map-root-user --mount sh -c '
    empty=$1; wt=$2; ev=$3
    mount --bind /dev/null /usr/bin/chromium-browser && mount --bind "$empty" /snap/bin && mount --bind "$empty" "$HOME/.cache/ms-playwright" || exit 97
    exec unshare --user --map-user=1000 --map-group=1000 sh -c '"'"'
      wt=$1; ev=$2
      echo "ns-check: id=$(id -u) chromium-browser=$(/usr/bin/chromium-browser --version >/dev/null 2>&1; echo rc=$?) snap-entries=$(ls /snap/bin | wc -l) ms-playwright-entries=$(ls -A "$HOME/.cache/ms-playwright" | wc -l) override=${PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH:-unset} worktree=$wt"
      exec env PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH" NO_COLOR=1 NODE_OPTIONS="--import file://$ev/runtime-probe.mjs" \
        oc-focused --worktree "$wt" ui/src/styles/background-invalidation.node.test.ts ui/src/styles/incognito-shade.browser.test.ts
    '"'"' sh "$wt" "$ev"' sh "$EV/empty-dir" "$wt" "$EV"
  echo "oc-focused rc=$?"
  echo "=== end $label $(date -u +%FT%TZ) ==="
} >"$log" 2>&1
grep -E '^ns-check|^VERDICT|^receipt|oc-focused rc=' "$log"
