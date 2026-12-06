#!/usr/bin/env bash
# run-slowpath.sh <label> <ci|noci> <quota>  — slow-path control file in the slowpath worktree.
set -u
EV=/tmp/classify-906c2387-evidence.zWRKXf
label="$1"; mode="$2"; quota="$3"
cd /tmp/classify-906c2387-wt.qF9xQn/slowpath-906c2387 || exit 2
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH" OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1
unset FORCE_COLOR; umask 022
envargs=(); if [ "$mode" = ci ]; then envargs+=(CI=true); else envargs+=(-u CI); fi
log=$EV/slowpath/$label.log
echo "START $(date -u +%FT%TZ) mode=$mode quota=$quota head=$(git rev-parse --short HEAD) patch=$(git diff | sha256sum | cut -c1-12) loadavg=$(cut -d' ' -f1-3 /proc/loadavg)" > $log
systemd-run --user --scope -p CPUQuota=${quota}% --quiet -- env "${envargs[@]}" node scripts/run-vitest.mjs run --config test/vitest/vitest.infra.config.ts --maxWorkers=1 src/agents/command/attempt-execution.continue-work-token.test.ts >> $log 2>&1
echo "END rc=$? loadavg=$(cut -d' ' -f1-3 /proc/loadavg)" >> $log
echo "SLOWPATH $label $(sed 's/\x1b\[[0-9;]*m//g' $log | grep -E '^ *(✓|×) ' | sed -E 's/.*token-form parity\) > //' | cut -c1-48 | sed -E 's/^(.{0,48}).*/\1/' | tr '\n' '|') $(sed 's/\x1b\[[0-9;]*m//g' $log | grep -E 'AssertionError' | head -1 | cut -c1-90) $(tail -1 $log)" | tee -a $EV/slowpath/results.log
