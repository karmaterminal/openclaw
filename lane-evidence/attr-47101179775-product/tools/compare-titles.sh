#!/usr/bin/env bash
# compare-titles.sh <run-label> <test-file>: compare the local run's failing titles with CI's × rows for the file.
set -uo pipefail
label=$1; file=$2
lane=$(cd "$(dirname "$0")/.." && pwd)
slug=$(printf '%s' "$file" | tr '/' '_')
log="$lane/runs/$label/$slug.log"; ci="$lane/ci/$slug.ci.txt"
[ -f "$log" ] || { echo "[$label] $file :: NO LOG"; exit 0; }
norm() { sed -E 's/ [0-9]+ms$//; s/[[:space:]]+$//'; }
local_titles=$(sed -E 's/\x1B\[[0-9;?]*[[:alpha:]~]//g' "$log" | grep -E '^ × ' | sed -E 's/^ × \|[^|]*\| //' | sed -E "s|^$file > ||" | norm | sort -u)
ci_titles=$(sed -n '/^--- x rows/,/^--- FAIL/p' "$ci" | grep -E '×' | sed -E 's/^[[:space:]]*×[[:space:]]+[^[:space:]]+( \([^)]*\))?[[:space:]]+//' | sed -E "s|^$file > ||" | norm | sort -u)
verdict=$(sed -E 's/\x1B\[[0-9;?]*[[:alpha:]~]//g' "$log" | grep -E '^VERDICT' | tail -1)
nl=$(printf '%s\n' "$local_titles" | grep -c . ); nc=$(printf '%s\n' "$ci_titles" | grep -c .)
if [ "$local_titles" = "$ci_titles" ]; then same="SAME-TITLES-AS-CI"; else same="DIFFERENT"; fi
echo "[$label] $file :: $verdict :: local-failing=$nl ci-failing=$nc :: $same"
if [ "$same" = DIFFERENT ]; then
  comm -23 <(printf '%s\n' "$local_titles") <(printf '%s\n' "$ci_titles") | sed 's/^/    local-only: /'
  comm -13 <(printf '%s\n' "$local_titles") <(printf '%s\n' "$ci_titles") | sed 's/^/    ci-only:    /'
fi
