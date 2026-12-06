#!/usr/bin/env bash
# replay-subshard.sh <checkout-dir> <sha-label> <cl3|cl40> <iter> [extra env assignments...]
# Replays the exact routing-plan group through the target's own scripts/ci-run-node-test-shard.mts
# with the batch runner's env (CI=true), 1 worker, CPUQuota=200%.
#   cl3:  compact-large-3 / core-runtime-infra-storage-state-hosted-9 (64 files, infra)
#   cl40: compact-large-40 / agentic-control-plane-agent-chat-hosted-2 (26 files, gateway-server)
set -uo pipefail
dir="$1"; sha="$2"; which="$3"; iter="$4"; shift 4
EVID=/tmp/classify-906c2387-evidence.zWRKXf
case "$which" in
  cl3) group="$EVID/cl3-storage-state-hosted-9.group.json";;
  cl40) group="$EVID/cl40-agent-chat-hosted-2.group.json";;
  *) echo "bad $which"; exit 2;;
esac
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH"
export OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1 CI=true
unset FORCE_COLOR
umask 022
cd "$dir" || exit 2
mkdir -p "$EVID/subshard"
log="$EVID/subshard/$which-$sha-$(printf '%02d' "$iter").log"
if [ -f "$log" ] && grep -q '^END ' "$log"; then echo "skip $log"; exit 0; fi
# The group's own env (OPENCLAW_VITEST_MAX_WORKERS) is overridden to 1 worker locally.
groups="[$(python3 -I -c 'import json,sys; g=json.load(open(sys.argv[1])); g["env"]=None; print(json.dumps(g,separators=(",",":")))' "$group")]"
{
  echo "START $(date -u +%FT%TZ) sha=$sha head=$(git rev-parse --short HEAD) which=$which iter=$iter node=$(node -v) loadavg_before=$(cut -d' ' -f1-3 /proc/loadavg) extra=[$*]"
  t0=$(date +%s.%N)
  systemd-run --user --scope -p CPUQuota=200% --quiet -- env "$@" \
    OPENCLAW_NODE_TEST_GROUPS_JSON="$groups" OPENCLAW_NODE_TEST_PLAN_CONCURRENCY=1 \
    OPENCLAW_VITEST_MAX_WORKERS=1 OPENCLAW_TEST_PROJECTS_PARALLEL=1 OPENCLAW_CI_TEST_RUNTIME_POLICY=node \
    RUNNER_ENVIRONMENT=github-hosted FROZEN_TARGET=false NODE_OPTIONS=--max-old-space-size=8192 \
    OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS=600000 \
    node --import tsx scripts/ci-run-node-test-shard.mts 2>&1
  rc=$?
  t1=$(date +%s.%N)
  echo "END $(date -u +%FT%TZ) rc=$rc wall=$(printf '%.1f' "$(echo "$t1 - $t0" | bc)") loadavg_after=$(cut -d' ' -f1-3 /proc/loadavg)"
} > "$log" 2>&1
clean=$(sed 's/\x1b\[[0-9;]*m//g' "$log")
target=$(printf '%s\n' "$clean" | grep -E '(✓|×).*(bare CONTINUE_WORK:N token arms|prepares session lifecycle selection for agent-choice)' | head -1 | grep -o -E '✓|×|[0-9]+ms$' | tr '\n' ' ')
files=$(printf '%s\n' "$clean" | grep -E 'Test Files ' | sed -E 's/.*Test Files\s+//' | tr '\n' ';')
tests=$(printf '%s\n' "$clean" | grep -E '^\S*\s*Tests ' | sed -E 's/.*Tests\s+//' | tr '\n' ';')
fails=$(printf '%s\n' "$clean" | grep -E ' × ' | sed -E 's/^.*× +//' | cut -c1-200 | tr '\n' '|')
echo "SUBSHARD which=$which sha=$sha iter=$iter $(grep -E '^END' "$log" | cut -d' ' -f3-) target=[$target] files=[$files] tests=[$tests] fails=[$fails] extra=[$*]" | tee -a "$EVID/subshard/subshard-results.log"
