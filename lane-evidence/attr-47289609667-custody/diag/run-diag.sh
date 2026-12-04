#!/usr/bin/env bash
# Diagnostic (not a control): the composite's sweeper with console tags on sweepOnce's early returns and the abort
# attempt; loop the spawn-acceptance file (then launch-dispatch) under the same inputs until a red shows which path ran.
set -uo pipefail
LANE=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-attr-47289609667-custody/lane-evidence/attr-47289609667-custody
D=/tmp/attr-47289609667-custody-scratch.KEAE1u/diag-16d33a13
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH"; export NO_COLOR=1 OPENCLAW_VITEST_RUNTIME=node; unset FORCE_COLOR
OUT="$LANE/diag"; SUM="$OUT/summary.txt"
run() { # file label max
  local file=$1 label=$2 max=$3 i rc log extra
  for i in $(seq 1 "$max"); do
    log="$OUT/$label.run$i.log"; extra=(); [ -e "$D/node_modules" ] || extra=(--link-deps-from /home/figs/flesh_beast_best_beast/source/WORKTREES/cont-v9-sentinel)
    { date -u +%FT%TZ; printf 'loadavg-start %s\n' "$(cut -d' ' -f1-3 /proc/loadavg)"; } > "$log"; rc=0
    systemd-run --user --scope -q -p CPUQuota=200% -p MemoryMax=32G -- /home/figs/.local/bin/oc-focused --worktree "$D" "${extra[@]}" "$file" >> "$log" 2>&1 || rc=$?
    printf 'EXIT rc=%s at %s\n' "$rc" "$(date -u +%FT%TZ)" >> "$log"
    printf '%s run%s rc=%s %s\n' "$label" "$i" "$rc" "$(grep -E '^VERDICT ' "$log" | tail -1)" | tee -a "$SUM"
    [ "$rc" -ne 0 ] && return 0
  done
}
run src/agents/subagents/registry/subagent-registry.spawn-acceptance-custody.test.ts diag-spawn-acceptance 10
run src/agents/subagents/registry/subagent-registry.launch-dispatch-custody.test.ts diag-launch-dispatch 6
echo DIAG-DONE > "$OUT/DONE"
