#!/usr/bin/env bash
# attr-47289609667-custody: after the block controls finish, run (a) an interleaved SHA round-robin so host-load
# drift cannot masquerade as a SHA effect (same inputs as run-focused.sh), then (b) the compact-large-15 shard
# replay at 16d33a13 and at abd870c5 (run-shard.sh). Everything stays one-at-a-time.
set -uo pipefail
LANE=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-attr-47289609667-custody/lane-evidence/attr-47289609667-custody
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH"
export NO_COLOR=1 OPENCLAW_VITEST_RUNTIME=node
unset FORCE_COLOR
OUT="$LANE/controls/interleaved"; mkdir -p "$OUT"
SUM="$OUT/summary.txt"
SA=src/agents/subagents/registry/subagent-registry.spawn-acceptance-custody.test.ts
LD=src/agents/subagents/registry/subagent-registry.launch-dispatch-custody.test.ts
C=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-attr-47289609667-custody
P=/tmp/attr-47289609667-custody-scratch.KEAE1u/abd870c5
B=/tmp/attr-47289609667-custody-scratch.KEAE1u/151019db
while [ ! -f "$LANE/controls/focused/DONE" ]; do sleep 20; done
scope() { systemd-run --user --scope -q -p CPUQuota=200% -p MemoryMax=32G -- "$@"; }
one() { # label worktree file round
  local label=$1 wt=$2 file=$3 i=$4 rc=0
  local log="$OUT/$label.round$i.log"
  { date -u +%FT%TZ; printf 'loadavg-start %s\n' "$(cut -d' ' -f1-3 /proc/loadavg)"; } > "$log"
  scope /home/figs/.local/bin/oc-focused --worktree "$wt" "$file" >> "$log" 2>&1 || rc=$?
  printf 'EXIT rc=%s at %s loadavg-end %s\n' "$rc" "$(date -u +%FT%TZ)" "$(cut -d' ' -f1-3 /proc/loadavg)" >> "$log"
  printf '%s round%s rc=%s %s | %s\n' "$label" "$i" "$rc" "$(grep -E '^VERDICT ' "$log" | tail -1)" "$(sed 's/\x1b\[[0-9;]*m//g' "$log" | grep -E '^ FAIL ' | sed 's/.*(H1) > //; s/.*test.ts > //' | cut -c1-90 | paste -sd';')" | tee -a "$SUM"
}
echo "interleaved start=$(date -u +%FT%TZ) node=$(node --version) loadavg=$(cut -d' ' -f1-3 /proc/loadavg)" | tee -a "$SUM"
for i in 1 2 3 4; do
  one 16d33a13-spawn-acceptance "$C" "$SA" "$i"
  one abd870c5-spawn-acceptance "$P" "$SA" "$i"
  one 151019db-spawn-acceptance "$B" "$SA" "$i"
  one 16d33a13-launch-dispatch "$C" "$LD" "$i"
  one abd870c5-launch-dispatch "$P" "$LD" "$i"
  one 151019db-launch-dispatch "$B" "$LD" "$i"
done
echo "interleaved done=$(date -u +%FT%TZ)" | tee -a "$SUM"
echo INTERLEAVED-DONE > "$OUT/DONE"
bash "$LANE/controls/run-shard.sh" 16d33a13 "$C"
bash "$LANE/controls/run-shard.sh" abd870c5 "$P"
echo ALL-DONE > "$LANE/controls/ALL-DONE"
