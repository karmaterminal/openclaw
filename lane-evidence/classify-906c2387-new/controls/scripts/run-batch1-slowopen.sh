#!/usr/bin/env bash
# run-batch1.sh <dir> <label> <iter> : the 13-file first vitest batch of compact-large-40's
# agentic-control-plane-agent-chat-hosted-2 group (the batch that held agent-model-catalog), CI=true,
# 1 worker, CPUQuota=200%, with the race probe's RACE_OUT set (no-op in uninstrumented trees).
set -u
dir="$1"; label="$2"; iter="$3"; slowopen="${4:-0}"
EV=/tmp/classify-906c2387-evidence.zWRKXf
files=(src/gateway/server.sessions.archive-worktree-lifecycle.test.ts src/gateway/server.agent-input-authority.test.ts src/gateway/server.agent-runtime-authority-proof.test.ts src/gateway/server.sessions-send-guest.test.ts src/gateway/server.chat-abort-sibling-fanout.test.ts src/gateway/server.chat.cli-history.test.ts src/gateway/server.chat-first-turn-binding.test.ts src/gateway/server.agent-execution-shutdown.test.ts src/gateway/server.sessions.agent-model-catalog.test.ts src/gateway/server.agent.gateway-server-agent-b.test.ts src/gateway/server.sessions.archive-undo.integration.test.ts src/gateway/server.chat-preparation-failure.test.ts src/gateway/server.sessions.compaction-model.test.ts)
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH" OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1
unset FORCE_COLOR; umask 022
cd "$dir" || exit 2
log="$EV/race/batch1-$label-$(printf '%02d' "$iter").log"; out="$EV/race/batch1-$label-$(printf '%02d' "$iter").jsonl"; : > "$out"
echo "START $(date -u +%FT%TZ) label=$label slowopen=$slowopen head=$(git rev-parse --short HEAD) patch=$(git diff | sha256sum | cut -c1-12) iter=$iter loadavg=$(cut -d' ' -f1-3 /proc/loadavg)" > "$log"
systemd-run --user --scope -p CPUQuota=200% --quiet -- env CI=true RACE_OUT="$out" RACE_SLOW_OPEN_MS="$slowopen" OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS=600000 node scripts/run-vitest.mjs run --config test/vitest/vitest.gateway-server.config.ts --maxWorkers=1 "${files[@]}" >> "$log" 2>&1
echo "END $(date -u +%FT%TZ) rc=$? loadavg=$(cut -d' ' -f1-3 /proc/loadavg)" >> "$log"
clean=$(sed 's/\x1b\[[0-9;]*m//g' "$log")
order=$(printf '%s\n' "$clean" | awk '/(✓|×) \|/{match($0,/src\/gateway\/[^ ]+\.test\.ts/); f=substr($0,RSTART+12,RLENGTH-12); if (f!=last) {printf "%s,", f; last=f}}' | md5sum | cut -c1-8)
target=$(printf '%s\n' "$clean" | grep -E '(✓|×) .*prepares session lifecycle selection for agent-choice' | head -1 | grep -o -E '✓|×|[0-9]+ms$' | tr '\n' ' ')
echo "BATCH1 label=$label slowopen=$slowopen iter=$iter $(tail -1 "$log" | cut -d' ' -f3-) target=[$target] files=[$(printf '%s\n' "$clean" | grep -E 'Test Files ' | tail -1 | sed -E 's/.*Test Files\s+//')] fails=[$(printf '%s\n' "$clean" | grep -E ' × ' | sed -E 's/^.*× +//' | cut -c1-140 | tr '\n' '|')] order=$order acquireSchema=$(grep -c acquireSchema "$out") refused=$(grep -c grant-refused "$out")" | tee -a "$EV/race/results.log"
