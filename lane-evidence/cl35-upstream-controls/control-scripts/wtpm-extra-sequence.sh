#!/usr/bin/env bash
# Extra samples for the flaky worker-task-pool.memory test: 6 more rounds, head/upstream/fork interleaved, CI-like scope.
set -uo pipefail
CTL=$(cd "$(dirname "$0")" && pwd)
idx=$CTL/runs/WTPM-EXTRA.tsv
printf 'order\tlabel\tsha\tfile\tloadavg_before\tverdict\tfailing\n' >"$idx"
n=0
for round in 4 5 6 7 8 9; do for s in head upstream fork; do
  n=$((n+1)); label="x${round}-${s}-wtpm"
  "$CTL/run-control.sh" "$label" "$CTL/wt-$s" src/infra/worker-task-pool.memory.test.ts >"$CTL/runs/$label.stdout" 2>&1
  meta=$CTL/runs/$label.meta
  sha=$(sed -n 's/^sha=//p' "$meta"); la=$(sed -n 's/^loadavg_before=//p' "$meta" | cut -d' ' -f1-3)
  v=$(grep -E '^  VERDICT ' "$meta" | sed 's/^  //'); f=$(grep -E '^   × ' "$meta" | sed 's/^   × //' | sed -E 's/ [0-9]+ms$//' | paste -sd '|' -)
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$n" "$label" "$sha" "src/infra/worker-task-pool.memory.test.ts" "$la" "${v:-NO-VERDICT}" "${f:-}" >>"$idx"
done; done
echo "WTPM-EXTRA-DONE $(date -u +%FT%TZ)" >>"$idx"
