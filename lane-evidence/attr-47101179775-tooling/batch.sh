#!/usr/bin/env bash
# batch.sh <wt> <prefix> <file>... : serial ctl.sh runs, one file at a time
wt=$1; prefix=$2; shift 2
for f in "$@"; do
  lbl="$prefix-$(echo "$f" | tr '/' '_' | sed 's/\.test\.ts$//')"
  /tmp/attr-47101179775-udLW8g/tools/ctl.sh "$lbl" "$wt" -- "$f"
done
echo "BATCH DONE $prefix $wt"
