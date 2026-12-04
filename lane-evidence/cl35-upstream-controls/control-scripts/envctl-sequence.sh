#!/usr/bin/env bash
# CI-ENV single-input controls, after the baseline. Each at head (16d33a13) and upstream (7e596ee0).
set -uo pipefail
CTL=$(cd "$(dirname "$0")" && pwd)
idx=$CTL/runs/ENVCTL.tsv
printf 'order\tlabel\tsha\tfile\tcontrol\tloadavg_before\tverdict\tfailing\n' >"$idx"
n=0
run() { # label wt file control-desc args...
  local label=$1 wt=$2 file=$3 desc=$4; shift 4
  n=$((n+1))
  "$CTL/run-control.sh" "$label" "$wt" "$file" "$@" >"$CTL/runs/$label.stdout" 2>&1
  local meta=$CTL/runs/$label.meta
  local sha la v f
  sha=$(sed -n 's/^sha=//p' "$meta"); la=$(sed -n 's/^loadavg_before=//p' "$meta" | cut -d' ' -f1-3)
  v=$(grep -E '^  VERDICT ' "$meta" | sed 's/^  //'); f=$(grep -E '^   × ' "$meta" | sed 's/^   × //' | sed -E 's/ [0-9]+ms$//' | paste -sd '|' -)
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$n" "$label" "$sha" "$file" "$desc" "$la" "${v:-NO-VERDICT}" "${f:-}" >>"$idx"
}
NODEBIN=/home/figs/.nvm/versions/node/v26.12.1/bin
for s in head upstream; do
  # F6': the same CI-like scope WITHOUT MemoryMax (the single input removed) -> expected green
  for pair in usc:src/infra/update-startup-cached.test.ts usae:src/infra/update-startup.campaign-apply-error.test.ts uss:src/infra/update-startup-schedule.test.ts us:src/infra/update-startup.test.ts; do
    run "env-nomemmax-$s-${pair%%:*}" "$CTL/wt-$s" "${pair#*:}" "CPUQuota=200% only (no MemoryMax)" --no-memmax
  done
  # F3: PATH without setfacl (CI-like scope kept)
  run "env-nosetfacl-$s-pud" "$CTL/wt-$s" src/infra/package-update-permission-drift.test.ts "PATH shim without setfacl/getfacl (MemoryMax=32G kept)" --path "$NODEBIN:$CTL/shim-nosetfacl:/home/figs/.local/bin"
  # F2: CI=true with no bun on PATH (CI-like scope kept)
  run "env-ci-true-$s-urri" "$CTL/wt-$s" src/infra/update-retained-runtime-imports.process.test.ts "CI=true, no bun on PATH (MemoryMax=32G kept)" --env CI=true
done
echo "ENVCTL-SEQUENCE-DONE $(date -u +%FT%TZ)" >>"$idx"
