#!/usr/bin/env bash
# unmodified focused rounds: oc-focused on tui-console-pty.e2e.test.ts, 200% CPU quota, one worker
set -uo pipefail
W="/tmp/classify-1598-reds.ZjEuJr"; LANE="/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-classify-1598-reds"; BASE="/tmp/classify-1598-base-16d33a13.JSiyVE"
for pair in "bb847cd6:$LANE" "16d33a13:$BASE"; do
  tag=${pair%%:*}; dir=${pair#*:}
  for i in 1 2 3 4 5; do
    out="$W/local/$tag/round-$i.txt"
    { echo "head=$(git -C "$dir" rev-parse HEAD) start=$(date -u +%FT%TZ) loadavg=$(cut -d' ' -f1-3 /proc/loadavg) runtime=$(node --version)"; } > "$out"
    systemd-run --user --scope -q -p CPUQuota=200% "$HOME/.local/bin/oc-focused" --worktree "$dir" src/tui/tui-console-pty.e2e.test.ts >> "$out" 2>&1
    echo "rc=$? end=$(date -u +%FT%TZ)" >> "$out"
  done
done
echo ALL-DONE > "$W/local/five-rounds.done"
