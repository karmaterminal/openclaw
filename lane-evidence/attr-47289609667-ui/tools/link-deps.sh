#!/usr/bin/env bash
# link-deps.sh WORKTREE SOURCE : hardlink root + nested node_modules (cp -al) from SOURCE (realpath) into WORKTREE
set -uo pipefail
wt=$1; src=$(readlink -f "$2")
[ "$(sha256sum "$src/pnpm-lock.yaml" | cut -d' ' -f1)" = "$(sha256sum "$wt/pnpm-lock.yaml" | cut -d' ' -f1)" ] || { echo "lock mismatch"; exit 1; }
n=0
if [ -d "$src/node_modules" ] && [ ! -e "$wt/node_modules" ]; then cp -al "$src/node_modules" "$wt/node_modules" && n=$((n+1)); fi
while IFS= read -r s; do
  rel=${s#"$src/"}; dst="$wt/$rel"
  [ -e "$dst" ] && continue
  [ -d "$wt/$(dirname "$rel")" ] || continue
  cp -al "$s" "$dst" && n=$((n+1))
done < <(find "$src" -mindepth 2 -maxdepth 3 -type d -name node_modules -not -path "$src/.artifacts/*" -not -path "$src/node_modules/*" -print | sort)
echo "linked node_modules dirs: $n (source=$src)"
