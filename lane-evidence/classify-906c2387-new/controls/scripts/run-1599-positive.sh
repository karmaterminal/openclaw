#!/usr/bin/env bash
# Positive control for the #1599 recorder: the lease test file contains #1599's own regression case,
# which must record >=1 call with diverges:true. Also: recorder over the continue-work-token file.
set -u
EVID=/tmp/classify-906c2387-evidence.zWRKXf
d=/tmp/classify-906c2387-wt.qF9xQn/probe1599-906c2387
until ! systemctl --user is-active --quiet classify-906c2387-probe1599; do sleep 5; done
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH" OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1
unset FORCE_COLOR; umask 022
cd "$d" || exit 2
run() { # $1 label $2 config $3 file
  out="$EVID/probe1599/$1.jsonl"; : > "$out"; log="$EVID/probe1599/$1.log"
  echo "START $(date -u +%FT%TZ) loadavg=$(cut -d' ' -f1-3 /proc/loadavg)" > "$log"
  systemd-run --user --scope -p CPUQuota=200% --quiet -- env CI=true PROBE1599_OUT="$out" node scripts/run-vitest.mjs run --config "$2" --maxWorkers=1 "$3" >> "$log" 2>&1
  echo "END rc=$? calls=$(wc -l < "$out") diverging=$(grep -c '"diverges":true' "$out")" >> "$log"
  echo "PROBE1599 $1 $(tail -1 "$log") tests=[$(sed 's/\x1b\[[0-9;]*m//g' "$log" | grep -E '^\s*Tests ' | tail -1 | sed -E 's/^\s*Tests\s+//')]" | tee -a "$EVID/probe1599/results.log"
}
cfg=$(node --import ./scripts/tsx.mjs -e 'import("./scripts/test-projects.test-support.mts").then(m=>{const p=m.buildVitestRunPlans(["src/state/openclaw-agent-db-lease.test.ts"],process.cwd());console.log(p[0].config)})' 2>/dev/null | tail -1)
echo "PROBE1599 positive-control config=$cfg" >> "$EVID/probe1599/results.log"
run positive-lease-test "${cfg:-test/vitest/vitest.infra.config.ts}" src/state/openclaw-agent-db-lease.test.ts
run cwt-file test/vitest/vitest.infra.config.ts src/agents/command/attempt-execution.continue-work-token.test.ts
echo "PROBE1599-POSITIVE-DONE $(date -u +%FT%TZ)" >> "$EVID/probe1599/results.log"
