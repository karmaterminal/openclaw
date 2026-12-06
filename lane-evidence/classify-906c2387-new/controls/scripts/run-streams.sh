#!/usr/bin/env bash
# Three concurrent streams (one per SHA), each serial over iter 1..9 × {ci,noci} × {cwt,amc}.
# cwt (attempt-execution.continue-work-token.test.ts) is fork-only: absent at 7e596ee0, so that stream runs amc only.
set -u
SC=/tmp/classify-906c2387-scripts.kVXVzN
EVID=/tmp/classify-906c2387-evidence.zWRKXf
stream() { # $1 dir $2 label $3 tests
  for iter in 1 2 3 4 5 6 7 8 9; do
    for mode in ci noci; do
      for test in $3; do
        "$SC/run-control.sh" "$1" "$2" "$mode" "$test" "$iter" >/dev/null 2>&1
      done
    done
  done
  echo "STREAM-DONE $2 $(date -u +%FT%TZ)" >> "$EVID/controls/results.log"
}
echo "STREAMS-START $(date -u +%FT%TZ) loadavg=$(cut -d' ' -f1-3 /proc/loadavg)" >> "$EVID/controls/results.log"
stream /home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-classify-906c2387-new 906c2387 "cwt amc" &
stream /tmp/classify-906c2387-wt.qF9xQn/16d33a13 16d33a13 "cwt amc" &
stream /tmp/classify-906c2387-wt.qF9xQn/7e596ee0 7e596ee0 "amc" &
wait
echo "ALL-STREAMS-DONE $(date -u +%FT%TZ)" >> "$EVID/controls/results.log"
