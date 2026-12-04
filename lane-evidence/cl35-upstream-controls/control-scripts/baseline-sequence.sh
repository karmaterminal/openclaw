#!/usr/bin/env bash
# Interleaved baseline: rounds 1..3; per file: head (16d33a13) then upstream (7e596ee0); worker-task-pool.memory also fork (151019db).
set -uo pipefail
CTL=$(cd "$(dirname "$0")" && pwd)
files=(
  "pud:src/infra/package-update-permission-drift.test.ts"
  "urri:src/infra/update-retained-runtime-imports.process.test.ts"
  "usc:src/infra/update-startup-cached.test.ts"
  "usae:src/infra/update-startup.campaign-apply-error.test.ts"
  "uss:src/infra/update-startup-schedule.test.ts"
  "us:src/infra/update-startup.test.ts"
  "wtpm:src/infra/worker-task-pool.memory.test.ts"
)
idx=$CTL/runs/INDEX.tsv
[[ -s $idx ]] || printf 'order\tlabel\tsha\tfile\tloadavg_before\tverdict\tfailing\n' >"$idx"
n=0
for round in 1 2 3; do
  for entry in "${files[@]}"; do
    short=${entry%%:*}; file=${entry#*:}
    shas=(head upstream); [[ $short == wtpm ]] && shas+=(fork)
    for s in "${shas[@]}"; do
      n=$((n+1)); label="r${round}-${s}-${short}"
      "$CTL/run-control.sh" "$label" "$CTL/wt-$s" "$file" >"$CTL/runs/$label.stdout" 2>&1
      meta=$CTL/runs/$label.meta
      sha=$(sed -n 's/^sha=//p' "$meta"); la=$(sed -n 's/^loadavg_before=//p' "$meta" | cut -d' ' -f1-3)
      v=$(grep -E '^  VERDICT ' "$meta" | sed 's/^  //'); f=$(grep -E '^   × ' "$meta" | sed 's/^   × //' | sed -E 's/ [0-9]+ms$//' | paste -sd '|' -)
      printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$n" "$label" "$sha" "$file" "$la" "${v:-NO-VERDICT}" "${f:-}" >>"$idx"
    done
  done
done
echo "BASELINE-SEQUENCE-DONE $(date -u +%FT%TZ)" >>"$idx"
