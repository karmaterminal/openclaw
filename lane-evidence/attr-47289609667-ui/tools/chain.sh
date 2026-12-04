#!/usr/bin/env bash
# chain.sh TAG WORKTREE : serialized controls in one worktree (one run-vitest per tree at a time)
EV=$(cat /tmp/attr-47289609667-ui.evdir); tag=$1; wt=$2
"$EV/run-control.sh" "$tag-no-chromium-envoverride-1" "$wt" PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/nonexistent/ci-pod-has-no-chromium/chrome
"$EV/run-control.sh" "$tag-baseline-2" "$wt"
"$EV/run-control.sh" "$tag-baseline-3" "$wt"
echo "chain $tag done $(date -u +%FT%TZ)"
