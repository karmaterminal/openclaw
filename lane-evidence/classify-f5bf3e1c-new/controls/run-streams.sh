#!/usr/bin/env bash
# Three concurrent streams (one per SHA), each serial over iter 1..9 × {ci,noci} × {lifecycle,nativeref}.
set -u
EVID=/tmp/classify-f5bf3e1c-evidence.E3qv08
stream() { # $1 dir $2 label
  for iter in 1 2 3 4 5 6 7 8 9; do
    for mode in ci noci; do
      for test in lifecycle nativeref; do
        "$EVID/run-control.sh" "$1" "$2" "$mode" "$test" "$iter" >/dev/null 2>&1
      done
    done
  done
  echo "STREAM-DONE $2 $(date -u +%FT%TZ)" >> "$EVID/controls/results.log"
}
stream /home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-classify-f5bf3e1c-new f5bf3e1c &
stream /tmp/classify-f5bf3e1c-wt.6vKtPF/16d33a13 16d33a13 &
stream /tmp/classify-f5bf3e1c-wt.6vKtPF/7e596ee0 7e596ee0 &
wait
echo "ALL-STREAMS-DONE $(date -u +%FT%TZ)" >> "$EVID/controls/results.log"
