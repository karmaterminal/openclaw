#!/usr/bin/env bash
# #1599 reachability probe: instrumented clearAgentDatabaseLeaseVerifications (probe1599 worktree, 906c2387 + probe only).
set -u
SC=/tmp/classify-906c2387-scripts.kVXVzN
EVID=/tmp/classify-906c2387-evidence.zWRKXf
d=/tmp/classify-906c2387-wt.qF9xQn/probe1599-906c2387
mkdir -p "$EVID/probe1599"
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH"
export OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1
unset FORCE_COLOR
umask 022
cd "$d" || exit 2
for iter in 1 2 3; do
  out="$EVID/probe1599/focused-amc-$iter.jsonl"; : > "$out"
  log="$EVID/probe1599/focused-amc-$iter.log"
  echo "START $(date -u +%FT%TZ) iter=$iter loadavg=$(cut -d' ' -f1-3 /proc/loadavg)" > "$log"
  systemd-run --user --scope -p CPUQuota=200% --quiet -- env CI=true PROBE1599_OUT="$out" node scripts/run-vitest.mjs run --config test/vitest/vitest.gateway-server.config.ts --maxWorkers=1 src/gateway/server.sessions.agent-model-catalog.test.ts >> "$log" 2>&1
  echo "END rc=$? calls=$(wc -l < "$out") diverging=$(grep -c '"diverges":true' "$out")" >> "$log"
  echo "PROBE1599 focused iter=$iter $(tail -1 "$log") tests=[$(sed 's/\x1b\[[0-9;]*m//g' "$log" | grep -E '^\s*Tests ' | tail -1 | sed -E 's/^\s*Tests\s+//')]" | tee -a "$EVID/probe1599/results.log"
done
out="$EVID/probe1599/subshard-cl40.jsonl"; : > "$out"
"$SC/replay-subshard.sh" "$d" probe1599 cl40 1 PROBE1599_OUT="$out" > /dev/null
echo "PROBE1599 subshard-cl40 $(tail -1 "$EVID/subshard/subshard-results.log" | cut -c1-400) calls=$(wc -l < "$out") diverging=$(grep -c '"diverges":true' "$out")" | tee -a "$EVID/probe1599/results.log"
echo "PROBE1599-DONE $(date -u +%FT%TZ)" >> "$EVID/probe1599/results.log"
