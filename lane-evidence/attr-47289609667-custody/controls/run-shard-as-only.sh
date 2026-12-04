#!/usr/bin/env bash
# agents-support group only (60 files, 4 forks, CI env), ABBAAB order across the two composites, one at a time:
# the batch condition SHA-vs-SHA under matched host load. Each run ~5 min.
set -uo pipefail
LANE=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-attr-47289609667-custody/lane-evidence/attr-47289609667-custody
rm -f "$LANE/controls/ALL-DONE"
C=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-attr-47289609667-custody
P=/tmp/attr-47289609667-custody-scratch.KEAE1u/abd870c5
G="$LANE/ci/groups-agents-support-only.json"
bash "$LANE/controls/run-shard.sh" as-16d33a13-1 "$C" "$G"
bash "$LANE/controls/run-shard.sh" as-abd870c5-1 "$P" "$G"
bash "$LANE/controls/run-shard.sh" as-abd870c5-2 "$P" "$G"
bash "$LANE/controls/run-shard.sh" as-16d33a13-2 "$C" "$G"
bash "$LANE/controls/run-shard.sh" as-16d33a13-3 "$C" "$G"
bash "$LANE/controls/run-shard.sh" as-abd870c5-3 "$P" "$G"
echo ALL-DONE > "$LANE/controls/ALL-DONE"
echo AS-DONE > "$LANE/controls/shard/AS-DONE"
