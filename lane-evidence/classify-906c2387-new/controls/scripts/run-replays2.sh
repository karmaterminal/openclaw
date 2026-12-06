#!/usr/bin/env bash
# Second replay unit: cl3 iterations in descending order in clean replay2-<sha> trees, sharing the work with
# run-replays.sh (ascending); replay-subshard.sh skips any iteration whose log already exists.
set -u
SC=/tmp/classify-906c2387-scripts.kVXVzN; EVID=/tmp/classify-906c2387-evidence.zWRKXf; WT=/tmp/classify-906c2387-wt.qF9xQn
until ! systemctl --user is-active --quiet classify-906c2387-throttle && ! systemctl --user is-active --quiet classify-906c2387-widen; do sleep 10; done
echo "REPLAYS2-START $(date -u +%FT%TZ) loadavg=$(cut -d' ' -f1-3 /proc/loadavg)" >> "$EVID/subshard/subshard-results.log"
lane() { for iter in 3 2 1; do "$SC/replay-subshard.sh" "$WT/replay2-$1" "$1" cl3 "$iter" > /dev/null 2>&1; done; echo "REPLAY2-LANE-DONE $1 $(date -u +%FT%TZ)" >> "$EVID/subshard/subshard-results.log"; }
lane 906c2387 &
lane 16d33a13 &
lane 7e596ee0 &
wait
