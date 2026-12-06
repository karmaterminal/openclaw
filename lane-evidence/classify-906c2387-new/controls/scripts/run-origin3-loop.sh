#!/usr/bin/env bash
# Every broker "open" enqueue with its caller stacks, batch 1, both SHAs x2, slow open 600 ms (origin3-* trees).
set -u
SC=/tmp/classify-906c2387-scripts.kVXVzN; WT=/tmp/classify-906c2387-wt.qF9xQn
for i in 1 2; do
  "$SC/run-batch1-slowopen.sh" "$WT/origin3-906c2387" origin3-906c2387 "$i" 600 > /dev/null &
  "$SC/run-batch1-slowopen.sh" "$WT/origin3-7e596ee0" origin3-7e596ee0 "$i" 600 > /dev/null &
  wait
done
echo "BATCH1-ORIGIN3-DONE $(date -u +%FT%TZ)" >> /tmp/classify-906c2387-evidence.zWRKXf/race/results.log
