#!/usr/bin/env bash
# Slow-open (600 ms) batch-1 at both SHAs in the widen-* trees, after the focused slow-open runs finish.
set -u
SC=/tmp/classify-906c2387-scripts.kVXVzN; WT=/tmp/classify-906c2387-wt.qF9xQn
until ! systemctl --user is-active --quiet classify-906c2387-slowopen; do sleep 10; done
for i in 1 2 3; do
  "$SC/run-batch1-slowopen.sh" "$WT/widen-906c2387" slowopen-906c2387 "$i" 600 > /dev/null &
  "$SC/run-batch1-slowopen.sh" "$WT/widen-7e596ee0" slowopen-7e596ee0 "$i" 600 > /dev/null &
  wait
done
echo "BATCH1-SLOWOPEN-DONE $(date -u +%FT%TZ)" >> /tmp/classify-906c2387-evidence.zWRKXf/race/results.log
