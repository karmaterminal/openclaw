#!/usr/bin/env bash
# run-series.sh <worktree> <label-prefix> <groups.json> <first-index> <last-index> [EXTRA_NODE_OPTIONS]
# Serial replays (one run at a time; the CPU/memory scope is per run). Appends each run's
# analyzer output to runs/<label-prefix>.series.log and a one-line verdict table to
# runs/<label-prefix>.series.tsv. Never stops early on a red: the workorder wants counts.
set -uo pipefail
worktree=$1; prefix=$2; groups=$3; first=$4; last=$5; extra=${6:-}
LANE=${CL38B_LANE:-"$worktree/lane-evidence/cl38-two-worker-interleave"}
TOOLS="$LANE/tools"
series_log="$LANE/runs/${prefix}.series.log"
series_tsv="$LANE/runs/${prefix}.series.tsv"
[[ -f "$series_tsv" ]] || printf 'run\trc\tfiles\ttests_passed\ttests_failed\tmax_workers\tseconds\tverbatim2\trun_dir\n' > "$series_tsv"
for i in $(seq "$first" "$last"); do
  label=$(printf '%s-r%02d' "$prefix" "$i")
  before=$(ls -d "$LANE/runs/${label}-"* 2>/dev/null | wc -l)
  out=$(bash "$TOOLS/run-group.sh" "$worktree" "$label" "$groups" "$extra" 2>&1)
  rc=$?
  run_dir=$(printf '%s\n' "$out" | sed -n 's/^run_dir=//p' | tail -1)
  {
    echo "=================== $label rc=$rc ==================="
    printf '%s\n' "$out"
    bash "$TOOLS/analyze-run.sh" "$run_dir"
  } >> "$series_log" 2>&1
  files=$(grep -oE 'Test Files +[^(]*\([0-9]+\)' "$run_dir/ci-output.log" | grep -oE '\([0-9]+\)$' | tr -d '()' | head -1)
  passed=$(grep -E '^\[shard:[^]]*\] +Tests ' "$run_dir/ci-output.log" | grep -oE '[0-9]+ passed' | awk '{s+=$1} END{print s+0}')
  failed=$(grep -E '^\[shard:[^]]*\] +Tests ' "$run_dir/ci-output.log" | grep -oE '[0-9]+ failed' | awk '{s+=$1} END{print s+0}')
  maxw=$(bash "$TOOLS/analyze-run.sh" "$run_dir" | sed -n 's/.*max_concurrent_vitest_fork_workers=\([0-9]*\).*/\1/p' | head -1)
  secs=$(sed -n 's/^=== RESULT rc=[0-9]* seconds=\([0-9]*\) ===$/\1/p' "$run_dir/ci-output.log" | tail -1)
  v2=$(grep -E '\] +(✓|×) .*keeps a child result from closing' "$run_dir/ci-output.log" | grep -q '×' && echo FAIL || { grep -qE '\] +✓ .*keeps a child result from closing' "$run_dir/ci-output.log" && echo ok || echo missing; })
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$label" "$rc" "${files:-?}" "$passed" "$failed" "${maxw:-?}" "${secs:-?}" "$v2" "${run_dir#"$LANE/runs/"}" >> "$series_tsv"
done
echo "series done: $series_tsv"
cat "$series_tsv"
