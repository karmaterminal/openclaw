#!/usr/bin/env bash
# run-widen.sh : focused agent-model-catalog file in the widen-* trees (race probe + RACE_HOLD_MS lease hold),
# both SHAs concurrently per iteration, CI=true, 1 worker. Counts refused lease-less grants per run.
set -u
EV=/tmp/classify-906c2387-evidence.zWRKXf; WT=/tmp/classify-906c2387-wt.qF9xQn
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH" OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1
unset FORCE_COLOR; umask 022
one() { # $1 sha $2 hold $3 iter
  d=$WT/widen-$1; log=$EV/widen/amc-$1-slowopen$2-$(printf '%02d' "$3").log; out=${log%.log}.jsonl; : > "$out"
  ( cd "$d" && echo "START $(date -u +%FT%TZ) sha=$1 slowopen=$2 patch=$(git diff | sha256sum | cut -c1-12) loadavg=$(cut -d' ' -f1-3 /proc/loadavg)" > "$log" &&
    systemd-run --user --scope -p CPUQuota=200% --quiet -- env CI=true RACE_OUT="$out" RACE_HOLD_MS=0 RACE_SLOW_OPEN_MS="$2" node scripts/run-vitest.mjs run --config test/vitest/vitest.gateway-server.config.ts --maxWorkers=1 src/gateway/server.sessions.agent-model-catalog.test.ts >> "$log" 2>&1; echo "END rc=$?" >> "$log" )
  clean=$(sed 's/\x1b\[[0-9;]*m//g' "$log")
  echo "SLOWOPEN sha=$1 slowopen=$2 iter=$3 $(tail -1 "$log") tests=[$(printf '%s\n' "$clean" | grep -E '^\s*Tests ' | tail -1 | sed -E 's/^\s*Tests\s+//')] acquireSchema=$(grep -c acquireSchema "$out") refused=$(grep -c grant-refused "$out") scopeErrors=$(printf '%s\n' "$clean" | grep -c 'StateDatabaseMaintenanceScopeError') fails=[$(printf '%s\n' "$clean" | grep -E ' × ' | sed -E 's/^.*agent-model-catalog.test.ts > //' | cut -c1-70 | tr '\n' '|')]" | tee -a "$EV/widen/results.log"
}
for hold in 250 600; do
  for iter in 1 2 3; do
    one 906c2387 $hold $iter &
    one 7e596ee0 $hold $iter &
    wait
  done
done
echo "SLOWOPEN-DONE $(date -u +%FT%TZ)" >> "$EV/widen/results.log"
