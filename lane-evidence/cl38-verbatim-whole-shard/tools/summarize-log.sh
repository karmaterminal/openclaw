#!/usr/bin/env bash
# summarize-log.sh <ci-output.log>: per-invocation vitest summaries, totals, failing rows.
set -uo pipefail
log=$1
plain=$(sed -E 's/\x1b\[[0-9;?]*[[:alpha:]~]//g' "$log")
echo "## invocations"
grep -nE '\[test\] (starting|inner parallelism|passed|failed|running)|^\[shard:[^]]*\] (begin|end)|Test Files|^\s*Tests  |Start at|Duration|=== ' <<<"$plain" | sed -E 's/\[shard:[^]]*\] //'
echo "## totals (sum of per-invocation Tests lines)"
awk '/^\s*Tests  / || /\] +Tests  /{ line=$0; sub(/.*Tests +/,"",line); n=split(line,parts,/[|()]/); for(i=1;i<=n;i++){ if(parts[i] ~ /failed/){ split(parts[i],a," "); f+=a[1] } else if(parts[i] ~ /passed/){ split(parts[i],a," "); p+=a[1] } else if(parts[i] ~ /skipped/){ split(parts[i],a," "); s+=a[1] } else if(parts[i] ~ /todo/){ split(parts[i],a," "); t+=a[1] } } } END { printf "passed=%d failed=%d skipped=%d todo=%d\n", p, f, s, t }' <<<"$plain"
echo "## failing rows (×) and FAIL headers"
grep -nE '^\s*(\[shard:[^]]*\] )? ?×  |^\s*(\[shard:[^]]*\] )? ?FAIL  |Errors  [0-9]+ error|Worker exited unexpectedly|Failed Suites' <<<"$plain" | head -60
echo "## result"
grep -nE '=== RESULT' <<<"$plain"
