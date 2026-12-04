#!/usr/bin/env bash
# Same semantics as oc-focused link_deps_from: lock sha must match; cp -al root + nested node_modules.
set -euo pipefail
src=$1; wt=$2
s=$(sha256sum "$src/pnpm-lock.yaml" | awk '{print $1}'); d=$(sha256sum "$wt/pnpm-lock.yaml" | awk '{print $1}')
[[ "$s" == "$d" ]] || { echo "lock mismatch $wt"; exit 1; }
echo "lock sha256 $d (matches $src)"
count=0
if [[ -d "$src/node_modules" && ! -e "$wt/node_modules" ]]; then cp -al "$src/node_modules" "$wt/node_modules"; count=$((count+1)); fi
while IFS= read -r nm; do rel=${nm#"$src/"}; dst="$wt/$rel"; [[ -e "$dst" ]] && continue; [[ -d "$wt/$(dirname "$rel")" ]] || continue; mkdir -p "$(dirname "$dst")"; cp -al "$nm" "$dst"; count=$((count+1)); done < <(find "$src" -mindepth 2 -maxdepth 3 -type d -name node_modules -print | sort)
echo "linked node_modules dirs: $count into $wt"
