#!/usr/bin/env bash
# mirror-one.sh TREE LABEL RESULTS "<testNamePattern>" FILE
# Same CI-faithful env as run-shard.sh but runs one test via the shard runner with a PTY mirror file,
# so a *passing* exit's final PTY frames can be compared with the CI failure tail.
set -uo pipefail
TREE=$1; LABEL=$2; RESULTS=$3; PATTERN=$4; FILE=$5
mkdir -p "$RESULTS"
export OPENCLAW_TUI_PTY_MIRROR_PATH="$RESULTS/pty-mirror.txt"
# forward the name pattern through the shard runner's per-job vitest args
export OPENCLAW_NODE_TEST_VITEST_ARGS_JSON="$(PATTERN="$PATTERN" node -e 'process.stdout.write(JSON.stringify(["--testNamePattern", process.env.PATTERN]))')"
exec bash /tmp/attr-47289609667-ctrl.0KPNkw/run-shard.sh "$TREE" "$LABEL" "$RESULTS" "[\"$FILE\"]"
