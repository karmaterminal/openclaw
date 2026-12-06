#!/usr/bin/env bash
set -u
SC=/tmp/classify-906c2387-scripts.kVXVzN; WT=/tmp/classify-906c2387-wt.qF9xQn
lane() { for i in 1 2 3 4 5 6; do "$SC/run-batch1.sh" "$WT/race-$1" "race-$1" "$i" > /dev/null; done; echo "RACE-LANE-DONE $1 $(date -u +%FT%TZ)" >> /tmp/classify-906c2387-evidence.zWRKXf/race/results.log; }
lane 906c2387 &
lane 7e596ee0 &
wait
