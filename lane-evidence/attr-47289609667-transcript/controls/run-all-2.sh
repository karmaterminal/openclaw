#!/usr/bin/env bash
set -uo pipefail
LANE=$(cut -d= -f2 /tmp/attr-47289609667-transcript.lanedir)
W=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-attr-47289609667-transcript
U="$LANE/upstream-7e596ee0"
echo "run-all-2 start $(date -u +%FT%TZ)" >> "$LANE/run-all-2.status"
bash "$LANE/run-shard-hosted19.sh" hosted19-composite-16d33a13 "$W"; echo "hosted19 composite done rc=$(cat "$LANE/shard/hosted19-composite-16d33a13/rc") $(date -u +%FT%TZ)" >> "$LANE/run-all-2.status"
bash "$LANE/run-shard-hosted19.sh" hosted19-upstream-7e596ee0 "$U"; echo "hosted19 upstream done rc=$(cat "$LANE/shard/hosted19-upstream-7e596ee0/rc") $(date -u +%FT%TZ)" >> "$LANE/run-all-2.status"
echo "run-all-2 end $(date -u +%FT%TZ)" >> "$LANE/run-all-2.status"
