#!/usr/bin/env bash
# link-deps.sh <worktree> <sentinel-dir>
# Verbatim port of oc-focused's link_deps_from() (frond-scribe/scripts/oc-focused, --link-deps-from):
# requires equal pnpm-lock.yaml sha256, then hardlinks (cp -al) root node_modules and every
# depth-2..3 workspace node_modules that does not exist yet. oc-focused itself always runs a test
# afterwards; this lane only needs the dependency step, so the function is reproduced here.
set -euo pipefail
worktree=$1; source_dir=$2
[[ -d "$source_dir" ]] || { echo "dependency source is missing: $source_dir" >&2; exit 1; }
source_dir=$(cd "$source_dir" && pwd -P)  # physical path: find(1) does not descend a symlinked start point
[[ -f "$source_dir/pnpm-lock.yaml" && -f "$worktree/pnpm-lock.yaml" ]] || { echo "pnpm-lock.yaml missing" >&2; exit 1; }
src_hash=$(sha256sum "$source_dir/pnpm-lock.yaml" | awk '{print $1}')
dst_hash=$(sha256sum "$worktree/pnpm-lock.yaml" | awk '{print $1}')
[[ "$src_hash" == "$dst_hash" ]] || { echo "lock mismatch: pnpm-lock.yaml sha256 differs" >&2; exit 1; }
printf 'pnpm-lock.yaml sha256: %s (matches %s)\n' "$dst_hash" "$source_dir"
count=0
if [[ -d "$source_dir/node_modules" && ! -e "$worktree/node_modules" ]]; then
  cp -al "$source_dir/node_modules" "$worktree/node_modules"
  count=$((count + 1))
fi
while IFS= read -r src_node_modules; do
  rel=${src_node_modules#"$source_dir/"}
  dst="$worktree/$rel"
  [[ -e "$dst" ]] && continue
  [[ -d "$worktree/$(dirname "$rel")" ]] || continue
  mkdir -p "$(dirname "$dst")"
  cp -al "$src_node_modules" "$dst"
  count=$((count + 1))
done < <(find "$source_dir" -mindepth 2 -maxdepth 3 -type d -name node_modules -print | sort)
printf 'linked node_modules dirs: %d\n' "$count"
