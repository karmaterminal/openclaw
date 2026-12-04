#!/usr/bin/env bash
# attr-47289609667-custody: focused controls with CI-matched inputs, one at a time.
# Node 26.12.1 (nvm), OPENCLAW_VITEST_RUNTIME=node (ronan's run-vitest otherwise puts workers on Bun),
# NO_COLOR=1, FORCE_COLOR unset + umask 0022 (oc-focused), one worker (oc-focused --maxWorkers=1),
# each run inside systemd-run --user --scope -p CPUQuota=200% -p MemoryMax=32G (CI pod: 8 cpu, memory.max 32 GiB).
# First run per worktree links the exact-lock deps (cp -al) from cont-v9-sentinel and runs the runtime probe.
set -uo pipefail
LANE=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-attr-47289609667-custody/lane-evidence/attr-47289609667-custody
SENTINEL=/home/figs/flesh_beast_best_beast/source/WORKTREES/cont-v9-sentinel
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH"
export NO_COLOR=1 OPENCLAW_VITEST_RUNTIME=node
unset FORCE_COLOR
OUT="$LANE/controls/focused"
SUM="$OUT/summary.txt"
SA=src/agents/subagents/registry/subagent-registry.spawn-acceptance-custody.test.ts
LD=src/agents/subagents/registry/subagent-registry.launch-dispatch-custody.test.ts
scope() { systemd-run --user --scope -q -p CPUQuota=200% -p MemoryMax=32G -- "$@"; }
probe_and_link() { # label worktree
  local label=$1 wt=$2 rc=0
  local log="$LANE/probe/runtime-probe-$label-run.log"
  cp "$LANE/probe/attr-runtime-probe.test.ts.txt" "$wt/src/agents/subagents/registry/attr-runtime-probe.test.ts"
  date -u +%FT%TZ > "$log"
  ATTR_PROBE_OUT="$LANE/probe/runtime-probe-$label.json" scope /home/figs/.local/bin/oc-focused --worktree "$wt" --link-deps-from "$SENTINEL" src/agents/subagents/registry/attr-runtime-probe.test.ts >> "$log" 2>&1 || rc=$?
  printf 'EXIT rc=%s at %s\n' "$rc" "$(date -u +%FT%TZ)" >> "$log"
  rm -f "$wt/src/agents/subagents/registry/attr-runtime-probe.test.ts"
  printf 'probe %s rc=%s %s\n' "$label" "$rc" "$(grep -E '^VERDICT ' "$log" | tail -1)" | tee -a "$SUM"
}
run_set() { # label worktree file count
  local label=$1 wt=$2 file=$3 n=$4 i rc log
  for i in $(seq 1 "$n"); do
    log="$OUT/$label.run$i.log"
    date -u +%FT%TZ > "$log"
    rc=0
    scope /home/figs/.local/bin/oc-focused --worktree "$wt" "$file" >> "$log" 2>&1 || rc=$?
    printf 'EXIT rc=%s at %s\n' "$rc" "$(date -u +%FT%TZ)" >> "$log"
    printf '%s run%s rc=%s %s\n' "$label" "$i" "$rc" "$(grep -E '^VERDICT ' "$log" | tail -1)" | tee -a "$SUM"
  done
}
C=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-attr-47289609667-custody
P=/tmp/attr-47289609667-custody-scratch.KEAE1u/abd870c5
B=/tmp/attr-47289609667-custody-scratch.KEAE1u/151019db
echo "node=$(node --version) start=$(date -u +%FT%TZ) loadavg=$(cut -d' ' -f1-3 /proc/loadavg)" | tee -a "$SUM"
probe_and_link abd870c5 "$P"
probe_and_link 151019db "$B"
run_set 16d33a13-spawn-acceptance "$C" "$SA" 5
run_set 16d33a13-launch-dispatch  "$C" "$LD" 5
run_set abd870c5-spawn-acceptance "$P" "$SA" 5
run_set abd870c5-launch-dispatch  "$P" "$LD" 5
run_set 151019db-spawn-acceptance "$B" "$SA" 3
run_set 151019db-launch-dispatch  "$B" "$LD" 3
echo "done=$(date -u +%FT%TZ) loadavg=$(cut -d' ' -f1-3 /proc/loadavg)" | tee -a "$SUM"
echo FOCUSED-DONE > "$OUT/DONE"
