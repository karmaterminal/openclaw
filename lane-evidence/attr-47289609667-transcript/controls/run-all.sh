#!/usr/bin/env bash
set -uo pipefail
LANE=$(cut -d= -f2 /tmp/attr-47289609667-transcript.lanedir)
W=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-attr-47289609667-transcript
U="$LANE/upstream-7e596ee0"
echo "run-all start $(date -u +%FT%TZ)" >> "$LANE/run-all.status"
bash "$LANE/run-focused-x5.sh"; echo "focused done rc=$? $(date -u +%FT%TZ)" >> "$LANE/run-all.status"
bash "$LANE/run-shard.sh" composite-16d33a13 "$W"; echo "shard composite done rc=$? $(date -u +%FT%TZ)" >> "$LANE/run-all.status"
bash "$LANE/run-shard.sh" upstream-7e596ee0 "$U"; echo "shard upstream done rc=$? $(date -u +%FT%TZ)" >> "$LANE/run-all.status"
echo "run-all end $(date -u +%FT%TZ)" >> "$LANE/run-all.status"
