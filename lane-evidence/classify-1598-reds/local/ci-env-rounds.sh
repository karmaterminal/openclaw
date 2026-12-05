#!/usr/bin/env bash
# diagnostic: same focused run with CI-like env (CI=true GITHUB_ACTIONS=true) so useVitestWorkerCache() is false, lane worktree (already reverted to HEAD)
set -uo pipefail
W="/tmp/classify-1598-reds.ZjEuJr"; LANE="/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-classify-1598-reds"
for i in 1 2 3; do
  out="$W/local/bb847cd6-ci-env/round-$i.txt"
  { echo "head=$(git -C "$LANE" rev-parse HEAD) env=CI=true,GITHUB_ACTIONS=true start=$(date -u +%FT%TZ) loadavg=$(cut -d' ' -f1-3 /proc/loadavg)"; } > "$out"
  systemd-run --user --scope -q -p CPUQuota=200% env CI=true GITHUB_ACTIONS=true "$HOME/.local/bin/oc-focused" --worktree "$LANE" src/tui/tui-console-pty.e2e.test.ts >> "$out" 2>&1
  echo "rc=$? end=$(date -u +%FT%TZ)" >> "$out"
done
echo ALL-DONE > "$W/local/ci-env-rounds.done"
