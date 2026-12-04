#!/usr/bin/env bash
# Resume of run-upstream-controls.sh after the shared isolation wrapper vanished (runs exited 127):
# stripe7 02-05 then pair5 01-10 at 7e596ee0, serial, with the vendored wrapper.
set -uo pipefail
LANE=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-cl38-two-worker-interleave/lane-evidence/cl38-two-worker-interleave
UP=/home/figs/flesh_beast_best_beast/source/WORKTREES/cl38b-upstream-7e596ee0
export CL38B_LANE="$LANE"
echo "upstream head: $(git -C "$UP" rev-parse HEAD)"
bash "$LANE/tools/run-series.sh" "$UP" up-stripe7 "$LANE/groups/groups-stripe7.json" 2 5
bash "$LANE/tools/run-series.sh" "$UP" up-pair5 "$LANE/groups/groups-pair5.json" 1 10
echo "upstream controls (resume) done"
