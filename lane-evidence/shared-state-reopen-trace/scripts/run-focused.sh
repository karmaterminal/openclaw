#!/usr/bin/env bash
# run-focused.sh <tree> <label> <iter> <file>... : focused gateway-server vitest run, CI=true, 1 worker,
# CPUQuota=200%, TRACE_OUT/RACE_* env passed through to the probes (no-op in clean trees).
set -u
EV=/tmp/ssrt-ev.a8yKhy; WT=/tmp/ssrt-wt.kMRWIc
tree="$1"; label="$2"; iter="$3"; shift 3
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH" OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1
unset FORCE_COLOR; umask 022
cd "$WT/$tree" || exit 2
tag="$label-$(printf '%02d' "$iter")"; log="$EV/$tag.log"; out="$EV/$tag.jsonl"; : > "$out"
echo "START $(date -u +%FT%TZ) tree=$tree head=$(git rev-parse HEAD) patch=$(git diff | sha256sum | cut -c1-12) loadavg=$(cut -d' ' -f1-3 /proc/loadavg) env=[RACE_SLOW_OPEN_MS=${RACE_SLOW_OPEN_MS:-} SUPPRESS=${SSRT_SUPPRESS:-} ARM=${SSRT_ARM:-} GATE_MS=${SSRT_GATE_MS:-}]" > "$log"
systemd-run --user --scope -p CPUQuota=200% --quiet -- env CI=true TRACE_OUT="$out" RACE_OUT="$out" RACE_SLOW_OPEN_MS="${RACE_SLOW_OPEN_MS:-0}" SSRT_SUPPRESS="${SSRT_SUPPRESS:-}" SSRT_ARM="${SSRT_ARM:-}" SSRT_GATE_MS="${SSRT_GATE_MS:-}" OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS=600000 node scripts/run-vitest.mjs run --config test/vitest/vitest.gateway-server.config.ts --maxWorkers=1 "$@" >> "$log" 2>&1
rc=$?
echo "END $(date -u +%FT%TZ) rc=$rc loadavg=$(cut -d' ' -f1-3 /proc/loadavg)" >> "$log"
clean=$(sed 's/\x1b\[[0-9;]*m//g' "$log")
echo "RUN $tag rc=$rc tests=[$(printf '%s\n' "$clean" | grep -E '^\s+Tests ' | tail -1 | sed -E 's/.*Tests\s+//')] fails=[$(printf '%s\n' "$clean" | grep -E ' × ' | sed -E 's/^.*× +//' | cut -c1-120 | tr '\n' '|')] scopeErr=$(grep -c StateDatabaseMaintenanceScopeError "$log") entries=$(grep -c '"store-entry"' "$out") ownerOpens=$(grep -c '"owner-open"' "$out") gate=$(grep -o '"event":"gate-[a-z]*"' "$out" | head -1) arms=$(grep -c cleanup-retry-armed "$out") refused=$(grep -c grant-refused "$out")" | tee -a "$EV/results.log"
