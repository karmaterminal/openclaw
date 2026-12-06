#!/usr/bin/env bash
set -u
EVID=/tmp/classify-f5bf3e1c-evidence.E3qv08
for which in cl16 plugins; do
  "$EVID/replay-subshard.sh" /home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-classify-f5bf3e1c-new f5bf3e1c $which > "$EVID/controls/subshard-$which-f5bf3e1c.summary" 2>&1 &
  "$EVID/replay-subshard.sh" /tmp/classify-f5bf3e1c-wt.6vKtPF/16d33a13 16d33a13 $which > "$EVID/controls/subshard-$which-16d33a13.summary" 2>&1 &
  "$EVID/replay-subshard.sh" /tmp/classify-f5bf3e1c-wt.6vKtPF/7e596ee0 7e596ee0 $which > "$EVID/controls/subshard-$which-7e596ee0.summary" 2>&1 &
  wait
  echo "REPLAY-PHASE-DONE $which $(date -u +%FT%TZ)" >> "$EVID/controls/results.log"
done
echo "ALL-REPLAYS-DONE $(date -u +%FT%TZ)" >> "$EVID/controls/results.log"
