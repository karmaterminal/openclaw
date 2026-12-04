#!/usr/bin/env bash
# collect-gateway-logs.sh <worktree> <run_dir>
# After a run whose group env set OPENCLAW_TEST_FILE_LOG=1, the Gateway's file logger wrote
# <worktree>/.artifacts/test-logs/openclaw-vitest-<pid>-<date>.log (src/logging/logger.ts
# resolveDefaultActiveLogFile). Namespace pids repeat across runs, so copy the directory into the
# run dir and park the original under a stamped name (never rm).
set -euo pipefail
worktree=$1; run_dir=$2
src="$worktree/.artifacts/test-logs"
if [[ ! -d "$src" ]]; then
  echo "no $src" ; exit 0
fi
cp -a "$src" "$run_dir/gateway-logs"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
mv "$src" "${src}.done-${stamp}"
echo "collected $(ls "$run_dir/gateway-logs" | wc -l) log files into $run_dir/gateway-logs (parked ${src}.done-${stamp})"
