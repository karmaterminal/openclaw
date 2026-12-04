#!/usr/bin/env bash
# tabulate.sh OUTROOT -> markdown table of every control run (meta.txt + result lines)
set -uo pipefail
OUT=$1
printf '| run | sha | rc | seconds | tests | loadavg before | loadavg after | reds |\n|---|---|---|---|---|---|---|---|\n'
for d in "$OUT"/r*/; do
  n=$(basename "$d"); m="$d/meta.txt"
  sha=$(grep -E '^sha=' "$m" | cut -d= -f2 | cut -c1-8)
  rc=$(grep -E '^rc=' "$m" | cut -d= -f2); sec=$(grep -E '^seconds=' "$m" | cut -d= -f2)
  lb=$(grep -E '^loadavg_before=' "$m" | cut -d= -f2 | cut -d' ' -f1-3); la=$(grep -E '^loadavg_after=' "$m" | cut -d= -f2 | cut -d' ' -f1-3)
  tests=$(sed -e 's/\x1b\[[0-9;]*m//g' "$d/shard.log" | grep -aE 'Tests  ' | head -1 | sed -E 's/.*Tests  +//; s/ +/ /g')
  reds=$(sed -e 's/\x1b\[[0-9;]*m//g' "$d/shard.log" | grep -aE '^\[shard:core-runtime-tui-pty\] +× ' | sed -E 's/.*e2e\.test\.ts > //; s/ [0-9]+ms$//' | tr '\n' ';')
  printf '| %s | %s | %s | %s | %s | %s | %s | %s |\n' "$n" "$sha" "${rc:-?}" "${sec:-?}" "${tests:-?}" "$lb" "$la" "${reds:-none}"
done
