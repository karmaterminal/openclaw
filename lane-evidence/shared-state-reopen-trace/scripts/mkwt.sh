#!/usr/bin/env bash
# mkwt.sh <name> <sha>: detached worktree under /tmp/ssrt-wt.kMRWIc with node_modules hardlinked from the same-lock sentinel.
set -u
WT=/tmp/ssrt-wt.kMRWIc; SENT=/home/figs/flesh_beast_best_beast/source/WORKTREES/cont-v9-sentinel
REPO=/home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-shared-state-reopen-trace
name="$1"; sha="$2"; dst="$WT/$name"
git -C "$REPO" worktree add --detach "$dst" "$sha" >/dev/null 2>&1 || { echo "worktree add failed $name"; exit 1; }
[ "$(git -C "$dst" rev-parse HEAD:pnpm-lock.yaml)" = "$(git -C "$SENT" rev-parse HEAD:pnpm-lock.yaml)" ] || { echo "lock mismatch $name"; exit 1; }
cp -al "$SENT/node_modules" "$dst/node_modules"
n=0
while IFS= read -r d; do
  rel="${d#$SENT/}"; parent="$(dirname "$rel")"
  if [ -d "$dst/$parent" ] && [ ! -e "$dst/$rel" ]; then cp -al "$d" "$dst/$rel"; n=$((n+1)); fi
done < <(find "$SENT" -mindepth 2 -maxdepth 4 -name node_modules -type d -not -path "$SENT/node_modules/*" -prune)
echo "$name $(git -C "$dst" rev-parse HEAD) nested=$n status=$(git -C "$dst" status --porcelain | wc -l)"
