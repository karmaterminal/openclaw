#!/usr/bin/env bash
# run-tail-controls.sh: after the upstream controls — (a) three logged stripe7 runs at 7e596ee0
# (OPENCLAW_TEST_FILE_LOG=1, gateway logs collected) to see whether the first-turn AggregateError
# appears at upstream too; (b) the bare two-file pair (settle-turnover + verbatim) ×10 at abd870c5.
set -uo pipefail
LANE=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-cl38-two-worker-interleave/lane-evidence/cl38-two-worker-interleave
UP=/home/figs/flesh_beast_best_beast/source/WORKTREES/cl38b-upstream-7e596ee0
WT=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-cl38-two-worker-interleave
export CL38B_LANE="$LANE"
bash "$LANE/tools/run-diag-series.sh" "$UP" up-stripe7diag "$LANE/groups/groups-stripe7-filelog.json" 1 3
unset CL38B_LANE
bash "$LANE/tools/run-series.sh" "$WT" pair2 "$LANE/groups/groups-pair2.json" 1 10
echo "tail controls done"
