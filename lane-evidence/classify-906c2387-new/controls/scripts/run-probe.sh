#!/usr/bin/env bash
# run-probe.sh <cpuquota-percent> <ci|noci> <iter>
# Instrumented continue-work-token case in the probe worktree (906c2387 + probe patch only).
# Appends one JSON line per run to probe/cwt-probe.jsonl (turnMs, hop2AfterTurnMs, callsAt150).
set -uo pipefail
quota="$1"; mode="$2"; iter="$3"
EVID=/tmp/classify-906c2387-evidence.zWRKXf
dir=/tmp/classify-906c2387-wt.qF9xQn/probe-906c2387
log="$EVID/probe/q${quota}-$mode-$(printf '%02d' "$iter").log"
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH"
export OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1
unset FORCE_COLOR
umask 022
envargs=()
if [ "$mode" = ci ]; then envargs+=(CI=true); else envargs+=(-u CI); fi
envargs+=(PROBE_OUT="$EVID/probe/cwt-probe.jsonl" PROBE_LABEL="q${quota}-$mode-$iter")
cd "$dir" || exit 2
{
  echo "START $(date -u +%FT%TZ) quota=$quota mode=$mode iter=$iter loadavg_before=$(cut -d' ' -f1-3 /proc/loadavg)"
  systemd-run --user --scope -p CPUQuota=${quota}% --quiet -- env "${envargs[@]}" node scripts/run-vitest.mjs run --config test/vitest/vitest.infra.config.ts --maxWorkers=1 src/agents/command/attempt-execution.continue-work-token.test.ts 2>&1
  echo "END $(date -u +%FT%TZ) rc=$? loadavg_after=$(cut -d' ' -f1-3 /proc/loadavg)"
} > "$log" 2>&1
mark=$(sed 's/\x1b\[[0-9;]*m//g' "$log" | grep -E '(✓|×).*bare CONTINUE_WORK' | head -1 | grep -o -E '✓|×|[0-9]+ms$' | tr '\n' ' ')
echo "PROBE q=$quota mode=$mode iter=$iter mark=[$mark] $(tail -1 "$EVID/probe/cwt-probe.jsonl") load=[$(grep -o -E 'loadavg_before=[0-9. ]+' "$log" | cut -d= -f2)]" | tee -a "$EVID/probe/probe-results.log"
