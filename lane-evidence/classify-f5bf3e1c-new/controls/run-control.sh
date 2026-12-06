#!/usr/bin/env bash
# run-control.sh <checkout-dir> <sha-label> <ci|noci> <lifecycle|nativeref> <iter>
# One focused vitest run under CI's runtime shape (Node 26.12.1 + tsx, OPENCLAW_VITEST_RUNTIME=node,
# umask 022), one worker, CPUQuota=200%, loadavg logged before/after. Idempotent per log file.
set -uo pipefail
dir="$1"; sha="$2"; mode="$3"; test="$4"; iter="$5"
EVID=/tmp/classify-f5bf3e1c-evidence.E3qv08
case "$test" in
  lifecycle) cfg=test/vitest/vitest.infra.config.ts; file=src/agents/subagents/registry/subagent-registry-lifecycle.test.ts; title='rejects a yield after direct delete cleanup has been dispatched';;
  nativeref) cfg=test/vitest/vitest.plugins.config.ts; file=src/plugins/plugin-generation-artifact.native-reference.test.ts; title='captures native companions into state on another filesystem';;
  *) echo "bad test $test"; exit 2;;
esac
log="$EVID/controls/$test/$(printf '%02d' "$iter")-$sha-$mode.log"
if [ -f "$log" ] && grep -q '^RESULT ' "$log"; then echo "skip $log"; exit 0; fi
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH"
export OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1
unset FORCE_COLOR
umask 022
envargs=()
if [ "$mode" = ci ]; then envargs+=(CI=true); else envargs+=(-u CI); fi
cd "$dir" || exit 2
{
  echo "START $(date -u +%FT%TZ) sha=$sha head=$(git rev-parse --short HEAD) mode=$mode test=$test iter=$iter node=$(node -v) loadavg_before=$(cut -d' ' -f1-3 /proc/loadavg)"
  t0=$(date +%s.%N)
  systemd-run --user --scope -p CPUQuota=200% --quiet -- env "${envargs[@]}" node scripts/run-vitest.mjs run --config "$cfg" --maxWorkers=1 "$file" 2>&1
  rc=$?
  t1=$(date +%s.%N)
  echo "END $(date -u +%FT%TZ) rc=$rc wall=$(printf '%.1f' "$(echo "$t1 - $t0" | bc)") loadavg_after=$(cut -d' ' -f1-3 /proc/loadavg)"
} > "$log" 2>&1
rc=$(grep -o -E '^END .* rc=[0-9]+' "$log" | grep -o -E 'rc=[0-9]+' | cut -d= -f2)
wall=$(grep -o -E 'wall=[0-9.]+' "$log" | cut -d= -f2)
titleline=$(sed 's/\x1b\[[0-9;]*m//g' "$log" | grep -E "(✓|×|↓).*$title" | head -1)
mark=$(printf '%s' "$titleline" | grep -o -E '✓|×|↓' | head -1)
tms=$(printf '%s' "$titleline" | grep -o -E '[0-9]+ms$' | head -1)
tests=$(sed 's/\x1b\[[0-9;]*m//g' "$log" | grep -E '^\s*Tests ' | tail -1 | sed -E 's/^\s*Tests\s+//')
assertion=$(sed 's/\x1b\[[0-9;]*m//g' "$log" | grep -E 'AssertionError|Error:' | grep -v 'Plugin source capture cleanup' | head -1 | cut -c1-160)
lb=$(grep -o -E 'loadavg_before=[0-9. ]+' "$log" | cut -d= -f2); la=$(grep -o -E 'loadavg_after=[0-9. ]+' "$log" | cut -d= -f2)
echo "RESULT iter=$iter sha=$sha mode=$mode test=$test rc=$rc mark=${mark:-?} test_ms=${tms:-?} totals=[$tests] wall_s=$wall load_before=[$lb] load_after=[$la] assertion=[${assertion}]" | tee -a "$log" >> "$EVID/controls/results.log"
tail -1 "$EVID/controls/results.log"
