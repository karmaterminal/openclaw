#!/usr/bin/env bash
# run-diag-series.sh <worktree> <label-prefix> <groups-filelog.json> <first> <last>
# Like run-series.sh but for groups whose env sets OPENCLAW_TEST_FILE_LOG=1: after each run the
# Gateway file logs are collected into the run dir (collect-gateway-logs.sh) before the next run,
# because namespace pids repeat and the file names carry the pid.
set -uo pipefail
worktree=$1; prefix=$2; groups=$3; first=$4; last=$5
LANE=${CL38B_LANE:-"$worktree/lane-evidence/cl38-two-worker-interleave"}
TOOLS="$LANE/tools"
series_log="$LANE/runs/${prefix}.series.log"
for i in $(seq "$first" "$last"); do
  label=$(printf '%s-r%02d' "$prefix" "$i")
  out=$(bash "$TOOLS/run-group.sh" "$worktree" "$label" "$groups" "" 2>&1)
  rc=$?
  run_dir=$(printf '%s\n' "$out" | sed -n 's/^run_dir=//p' | tail -1)
  {
    echo "=================== $label rc=$rc ==================="
    printf '%s\n' "$out"
    bash "$TOOLS/collect-gateway-logs.sh" "$worktree" "$run_dir"
    bash "$TOOLS/analyze-run.sh" "$run_dir"
  } >> "$series_log" 2>&1
  printf '%s rc=%s run_dir=%s\n' "$label" "$rc" "$run_dir"
done
