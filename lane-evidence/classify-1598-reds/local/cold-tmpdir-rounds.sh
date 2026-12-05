#!/usr/bin/env bash
# diagnostic: fresh TMPDIR per round (cold tsx transform cache), timing patch applied, reverted after. (relaunch: v2, fixed local ordering)
set -uo pipefail
W="/tmp/classify-1598-reds.ZjEuJr"; LANE="/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-classify-1598-reds"; PATCH="/tmp/classify-1598-reds.ZjEuJr/local/connect-timing.patch"
if git -C "$LANE" diff --quiet -- src/tui/tui-console-pty.e2e.test.ts; then
  git -C "$LANE" apply "$PATCH" || { echo "apply failed" >> "$W/local/cold-tmpdir-rounds.log"; exit 1; }
else
  git -C "$LANE" apply --check -R "$PATCH" || { echo "worktree dirty with something other than the patch" >> "$W/local/cold-tmpdir-rounds.log"; exit 1; }
  echo "patch already applied" >> "$W/local/cold-tmpdir-rounds.log"
fi
run_round() {
  local label quota out T
  label=$1; quota=$2
  out="$W/local/bb847cd6-cold-tmpdir/$label.txt"
  T=$(mktemp -d /tmp/classify-1598-coldtmp.XXXXXX)
  { echo "head=$(git -C "$LANE" rev-parse HEAD)+connect-timing.patch TMPDIR=$T quota=$quota start=$(date -u +%FT%TZ) loadavg=$(cut -d' ' -f1-3 /proc/loadavg)"; } > "$out"
  if [ "$quota" = yes ]; then
    systemd-run --user --scope -q -p CPUQuota=200% env TMPDIR="$T" "$HOME/.local/bin/oc-focused" --worktree "$LANE" src/tui/tui-console-pty.e2e.test.ts >> "$out" 2>&1
  else
    env TMPDIR="$T" "$HOME/.local/bin/oc-focused" --worktree "$LANE" src/tui/tui-console-pty.e2e.test.ts >> "$out" 2>&1
  fi
  echo "rc=$? end=$(date -u +%FT%TZ)" >> "$out"
  echo "tsx-cache-files=$(find "$T" -path '*tsx*' -type f 2>/dev/null | wc -l) tsx-cache-bytes=$(du -sb "$T" 2>/dev/null | cut -f1)" >> "$out"
}
run_round cold-q200-1 yes
run_round cold-q200-2 yes
run_round cold-q200-3 yes
run_round cold-noquota-1 no
run_round cold-noquota-2 no
git -C "$LANE" checkout -- src/tui/tui-console-pty.e2e.test.ts
echo "reverted; porcelain-lines=$(git -C "$LANE" status --porcelain | wc -l)" >> "$W/local/cold-tmpdir-rounds.log"
echo ALL-DONE > "$W/local/cold-tmpdir-rounds.done"
