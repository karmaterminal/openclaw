#!/usr/bin/env bash
# diagnostic: CI-like env (CI=true GITHUB_ACTIONS=true) at the base SHA 16d33a13 (detached worktree, clean), 3 rounds
set -uo pipefail
W="/tmp/classify-1598-reds.ZjEuJr"; BASE="/tmp/classify-1598-base-16d33a13.JSiyVE"
for i in 1 2 3; do
  out="$W/local/16d33a13-ci-env/round-$i.txt"
  { echo "head=$(git -C "$BASE" rev-parse HEAD) env=CI=true,GITHUB_ACTIONS=true start=$(date -u +%FT%TZ) loadavg=$(cut -d' ' -f1-3 /proc/loadavg) note=concurrent-with-lane-diagnostics"; } > "$out"
  systemd-run --user --scope -q -p CPUQuota=200% env CI=true GITHUB_ACTIONS=true "$HOME/.local/bin/oc-focused" --worktree "$BASE" src/tui/tui-console-pty.e2e.test.ts >> "$out" 2>&1
  echo "rc=$? end=$(date -u +%FT%TZ)" >> "$out"
done
echo ALL-DONE > "$W/local/ci-env-base-rounds.done"
