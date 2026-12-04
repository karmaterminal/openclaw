#!/usr/bin/env bash
# Second shard-replay pair in reverse order (abd870c5 first, then 16d33a13), to test whether round 1's asymmetry
# (red at 16d33a13 while host load rose 2→9; green at abd870c5 while it fell 9→2) survives an order swap.
set -uo pipefail
LANE=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-attr-47289609667-custody/lane-evidence/attr-47289609667-custody
rm -f "$LANE/controls/ALL-DONE"
bash "$LANE/controls/run-shard.sh" abd870c5-r2 /tmp/attr-47289609667-custody-scratch.KEAE1u/abd870c5
bash "$LANE/controls/run-shard.sh" 16d33a13-r2 /home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-attr-47289609667-custody
echo ALL-DONE > "$LANE/controls/ALL-DONE"
echo ROUND2-DONE > "$LANE/controls/shard/ROUND2-DONE"
