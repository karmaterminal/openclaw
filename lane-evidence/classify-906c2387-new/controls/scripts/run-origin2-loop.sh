#!/usr/bin/env bash
# Slow-open (600 ms) batch-1 with enqueue-origin stacks, both SHAs, x3 (origin-* trees).
set -u
SC=/tmp/classify-906c2387-scripts.kVXVzN; WT=/tmp/classify-906c2387-wt.qF9xQn
for i in 1 2 3; do
  "$SC/run-batch1-slowopen.sh" "$WT/origin2-906c2387" origin2-906c2387 "$i" 600 > /dev/null &
  "$SC/run-batch1-slowopen.sh" "$WT/origin2-7e596ee0" origin2-7e596ee0 "$i" 600 > /dev/null &
  wait
done
echo "BATCH1-ORIGIN2-DONE $(date -u +%FT%TZ)" >> /tmp/classify-906c2387-evidence.zWRKXf/race/results.log
