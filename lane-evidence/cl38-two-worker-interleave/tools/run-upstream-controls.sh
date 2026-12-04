#!/usr/bin/env bash
# run-upstream-controls.sh: the step-4 controls at upstream 7e596ee0, strictly serial, recorded under this lane
# via CL38B_LANE: stripe7 ×5 (same files/order/env as the composite stripe runs) then pair5 ×10.
set -uo pipefail
LANE=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-cl38-two-worker-interleave/lane-evidence/cl38-two-worker-interleave
UP=/home/figs/flesh_beast_best_beast/source/WORKTREES/cl38b-upstream-7e596ee0
export CL38B_LANE="$LANE"
echo "upstream head: $(git -C "$UP" rev-parse HEAD)"
bash "$LANE/tools/run-series.sh" "$UP" up-stripe7 "$LANE/groups/groups-stripe7.json" 1 5
bash "$LANE/tools/run-series.sh" "$UP" up-pair5 "$LANE/groups/groups-pair5.json" 1 10
echo "upstream controls done"
