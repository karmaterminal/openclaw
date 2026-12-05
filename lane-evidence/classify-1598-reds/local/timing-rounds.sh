#!/usr/bin/env bash
# instrumented rounds: test-only timing probe (connect-timing.patch) applied, 5 rounds per SHA, then reverted.
set -uo pipefail
W="/tmp/classify-1598-reds.ZjEuJr"; LANE="/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-classify-1598-reds"; BASE="/tmp/classify-1598-base-16d33a13.JSiyVE"; PATCH="/tmp/classify-1598-reds.ZjEuJr/local/connect-timing.patch"
while [ ! -f "$W/local/five-rounds.done" ]; do sleep 5; done
for pair in "bb847cd6:$LANE" "16d33a13:$BASE"; do
  tag=${pair%%:*}; dir=${pair#*:}
  mkdir -p "$W/local/$tag-timing"
  git -C "$dir" apply "$PATCH" || { echo "apply failed $tag" >> "$W/local/timing-rounds.log"; continue; }
  git -C "$dir" diff --stat >> "$W/local/timing-rounds.log"
  for i in 1 2 3 4 5; do
    out="$W/local/$tag-timing/round-$i.txt"
    { echo "head=$(git -C "$dir" rev-parse HEAD)+connect-timing.patch start=$(date -u +%FT%TZ) loadavg=$(cut -d' ' -f1-3 /proc/loadavg)"; } > "$out"
    systemd-run --user --scope -q -p CPUQuota=200% "$HOME/.local/bin/oc-focused" --worktree "$dir" src/tui/tui-console-pty.e2e.test.ts >> "$out" 2>&1
    echo "rc=$? end=$(date -u +%FT%TZ)" >> "$out"
  done
  git -C "$dir" checkout -- src/tui/tui-console-pty.e2e.test.ts
  echo "$tag reverted; porcelain-lines=$(git -C "$dir" status --porcelain | wc -l)" >> "$W/local/timing-rounds.log"
done
echo ALL-DONE > "$W/local/timing-rounds.done"
