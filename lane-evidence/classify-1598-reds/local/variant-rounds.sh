#!/usr/bin/env bash
# single-variable variants in the lane worktree (clean HEAD), then one strace of the CI=true variant.
set -uo pipefail
W="/tmp/classify-1598-reds.ZjEuJr"; LANE="/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-classify-1598-reds"
while [ ! -f "$W/local/cold-tmpdir-rounds.done" ]; do sleep 5; done
run() { # label, env assignments...
  local label=$1; shift
  local out="$W/local/variants/$label.txt"
  { echo "head=$(git -C "$LANE" rev-parse HEAD) env=$* start=$(date -u +%FT%TZ) loadavg=$(cut -d' ' -f1-3 /proc/loadavg)"; } > "$out"
  systemd-run --user --scope -q -p CPUQuota=200% env "$@" "$HOME/.local/bin/oc-focused" --worktree "$LANE" src/tui/tui-console-pty.e2e.test.ts >> "$out" 2>&1
  echo "rc=$? end=$(date -u +%FT%TZ)" >> "$out"
}
run ci-only CI=true
run gha-only GITHUB_ACTIONS=true
run ci-only-2 CI=true
# strace: network+process syscalls of the whole tree, timestamps, so the child's idle gap is attributable
out="$W/local/variants/strace-ci.txt"
{ echo "head=$(git -C "$LANE" rev-parse HEAD) env=CI=true strace=-f -tt -e trace=network,process start=$(date -u +%FT%TZ)"; } > "$out"
systemd-run --user --scope -q -p CPUQuota=200% env CI=true strace -f -tt -s 400 -e trace=network,process -o "$W/local/variants/strace-ci.log" "$HOME/.local/bin/oc-focused" --worktree "$LANE" src/tui/tui-console-pty.e2e.test.ts >> "$out" 2>&1
echo "rc=$? end=$(date -u +%FT%TZ)" >> "$out"
echo ALL-DONE > "$W/local/variant-rounds.done"
