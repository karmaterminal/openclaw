#!/usr/bin/env bash
# run-all.sh <worktree> <label> [extra K=V ...]: run every file in files.txt through run-control.sh, one at a time,
# and append one TSV row per file to runs/<label>/summary.tsv (file, verdict, counts, failing test titles).
set -uo pipefail
wt=$1; label=$2; shift 2
here=$(cd "$(dirname "$0")" && pwd); lane=$(cd "$here/.." && pwd)
mkdir -p "$lane/runs/$label"
sum="$lane/runs/$label/summary.tsv"
: > "$sum"
while IFS= read -r file; do
  [ -n "$file" ] || continue
  start=$(date -u +%s)
  "$here/run-control.sh" "$wt" "$label" "$file" "$@" >/dev/null 2>&1
  slug=$(printf '%s' "$file" | tr '/' '_')
  log="$lane/runs/$label/$slug.log"
  clean=$(sed -E 's/\x1B\[[0-9;?]*[[:alpha:]~]//g' "$log")
  verdict=$(grep -E '^VERDICT' <<<"$clean" | tail -n1)
  failing=$(grep -E '^ × ' <<<"$clean" | sed -E 's/^ × +//' | cut -c1-200 | paste -sd '|' -)
  printf '%s\t%s\t%ss\t%s\n' "$file" "$verdict" "$(( $(date -u +%s) - start ))" "$failing" >> "$sum"
  echo "[$label] $file :: $verdict ($(( $(date -u +%s) - start ))s)"
done < "$here/files.txt"
echo "[$label] DONE $(date -u +%FT%TZ)"
