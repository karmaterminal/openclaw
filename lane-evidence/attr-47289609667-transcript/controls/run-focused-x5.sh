#!/usr/bin/env bash
# Focused ×N runs through oc-focused with CI-matched inputs:
# Node 26.12.1 (nvm), OPENCLAW_VITEST_RUNTIME=node (ronan otherwise runs workers on Bun),
# NO_COLOR=1, FORCE_COLOR unset (oc-focused), umask 0022 (oc-focused),
# each run inside: systemd-run --user --scope -p CPUQuota=200% -p MemoryMax=32G
set -uo pipefail
LANE=$(cut -d= -f2 /tmp/attr-47289609667-transcript.lanedir)
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH"
export NO_COLOR=1 OPENCLAW_VITEST_RUNTIME=node
unset FORCE_COLOR
OUT="$LANE/focused"
run_set() { # label worktree file count
  local label=$1 wt=$2 file=$3 n=$4 i rc log
  for i in $(seq 1 "$n"); do
    log="$OUT/$label.run$i.log"
    date -u +%FT%TZ > "$log"
    rc=0
    systemd-run --user --scope -q -p CPUQuota=200% -p MemoryMax=32G -- \
      /home/figs/.local/bin/oc-focused --worktree "$wt" "$file" >> "$log" 2>&1 || rc=$?
    printf 'EXIT rc=%s at %s\n' "$rc" "$(date -u +%FT%TZ)" >> "$log"
    printf '%s run%s rc=%s %s\n' "$label" "$i" "$rc" "$(grep -E '^VERDICT ' "$log" | tail -1)" | tee -a "$OUT/summary.txt"
  done
}
W=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-attr-47289609667-transcript
U="$LANE/upstream-7e596ee0"
echo "node=$(node --version) start=$(date -u +%FT%TZ)" | tee -a "$OUT/summary.txt"
run_set composite-recorder "$W" src/sessions/user-turn-transcript.recorder.test.ts 5
run_set upstream-utt "$U" src/sessions/user-turn-transcript.test.ts 5
run_set composite-utt "$W" src/sessions/user-turn-transcript.test.ts 5
echo "done=$(date -u +%FT%TZ)" | tee -a "$OUT/summary.txt"
