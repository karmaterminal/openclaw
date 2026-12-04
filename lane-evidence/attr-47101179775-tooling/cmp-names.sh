#!/usr/bin/env bash
# cmp-names.sh <run-log> <test-file> : compare CI failing names (fresh-names.txt) with the log's × rows
log=$1; file=$2
FN=/home/figs/scribe-archives/evidence-20261203-modeb-47101179775/fresh-names.txt
ci=$(grep -F "$file > " "$FN" | sed -E "s#^.*$file > ##" | sort -u)
loc=$(grep -E '^ × ' "$log" | sed -E 's/\x1B\[[0-9;?]*[[:alpha:]~]//g; s/^ × \|[^|]*\| //; s/ [0-9]+ms$//; s/ \[ ?retry.*$//' | sed -E "s#^$file > ##" | sort -u)
echo "CI names: $(printf '%s\n' "$ci" | grep -c .)   local × names: $(printf '%s\n' "$loc" | grep -c .)"
diff <(printf '%s\n' "$ci") <(printf '%s\n' "$loc") && echo "SAME-NAMES" || true
