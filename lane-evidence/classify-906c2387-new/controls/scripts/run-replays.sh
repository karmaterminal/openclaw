#!/usr/bin/env bash
# Per SHA (concurrent), serial: cl40 x3 then cl3 x3, each the exact routing-plan group, CI=true, 1 worker.
set -u
SC=/tmp/classify-906c2387-scripts.kVXVzN
EVID=/tmp/classify-906c2387-evidence.zWRKXf
WT=/tmp/classify-906c2387-wt.qF9xQn
lane() { # $1 sha8
  for which in cl40 cl3; do
    for iter in 1 2 3; do
      "$SC/replay-subshard.sh" "$WT/replay-$1" "$1" "$which" "$iter" > /dev/null 2>&1
    done
  done
  echo "REPLAY-LANE-DONE $1 $(date -u +%FT%TZ)" >> "$EVID/subshard/subshard-results.log"
}
mkdir -p "$EVID/subshard"
echo "REPLAYS-START $(date -u +%FT%TZ) loadavg=$(cut -d' ' -f1-3 /proc/loadavg)" >> "$EVID/subshard/subshard-results.log"
lane 906c2387 &
lane 16d33a13 &
lane 7e596ee0 &
wait
echo "ALL-REPLAYS-DONE $(date -u +%FT%TZ)" >> "$EVID/subshard/subshard-results.log"
