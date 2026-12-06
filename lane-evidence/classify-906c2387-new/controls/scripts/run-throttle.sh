#!/usr/bin/env bash
# Unmodified continue-work-token file under CPU throttle at 906c2387 (lane tree) and 16d33a13, after the
# focused streams release those trees. CI=true, 1 worker. Interleaved per iteration.
set -u
EV=/tmp/classify-906c2387-evidence.zWRKXf
until ! systemctl --user is-active --quiet classify-906c2387-streams; do sleep 10; done
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH" OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1
unset FORCE_COLOR; umask 022
mkdir -p "$EV/throttle"
one() { # $1 dir $2 sha $3 quota $4 iter
  log="$EV/throttle/cwt-$2-q$3-$(printf '%02d' "$4").log"
  ( cd "$1" && echo "START $(date -u +%FT%TZ) sha=$2 head=$(git rev-parse --short HEAD) quota=$3 loadavg=$(cut -d' ' -f1-3 /proc/loadavg)" > "$log" &&
    systemd-run --user --scope -p CPUQuota=$3% --quiet -- env CI=true node scripts/run-vitest.mjs run --config test/vitest/vitest.infra.config.ts --maxWorkers=1 src/agents/command/attempt-execution.continue-work-token.test.ts >> "$log" 2>&1; echo "END rc=$? loadavg=$(cut -d' ' -f1-3 /proc/loadavg)" >> "$log" )
  mark=$(sed 's/\x1b\[[0-9;]*m//g' "$log" | grep -E '(✓|×) .*bare CONTINUE_WORK' | head -1 | grep -o -E '✓|×|[0-9]+ms$' | tr '\n' ' ')
  echo "THROTTLE sha=$2 q=$3 iter=$4 target=[$mark] $(sed 's/\x1b\[[0-9;]*m//g' "$log" | grep -E 'AssertionError' | head -1 | cut -c1-90) $(tail -1 "$log")" | tee -a "$EV/throttle/results.log"
}
for iter in 1 2 3; do
  for q in 100 50; do
    one /home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-classify-906c2387-new 906c2387 $q $iter &
    one /tmp/classify-906c2387-wt.qF9xQn/16d33a13 16d33a13 $q $iter &
    wait
  done
done
echo "THROTTLE-DONE $(date -u +%FT%TZ)" >> "$EV/throttle/results.log"
