#!/usr/bin/env bash
# run-consumers.sh <tree>: every test file that references deleteSubagentSessionForCleanup at 16d33a13, one oc-focused run each.
set -u
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH"
tree=/tmp/ssrt-wt.kMRWIc/$1; EV=/tmp/ssrt-ev.a8yKhy/consumers-$1; mkdir -p "$EV"
cd "$tree" || exit 2
for f in src/agents/subagent-session-cleanup.test.ts src/gateway/server.agent-execution-shutdown.test.ts src/gateway/hosted-lifecycle-dispatch.test.ts src/agents/subagents/registry/subagent-registry.completion-authority.test.ts src/auto-reply/continuation/work-dispatch.classification-and-cap.test.ts src/auto-reply/continuation/work-dispatch.durable-2.test.ts src/auto-reply/continuation/work-dispatch.durable-3.test.ts src/auto-reply/continuation/work-dispatch.durable-4.test.ts src/auto-reply/continuation/work-dispatch.durable-5.test.ts src/auto-reply/continuation/work-dispatch.durable-6.test.ts src/auto-reply/continuation/work-dispatch.durable-7.test.ts src/auto-reply/continuation/work-dispatch.durable-8.test.ts src/auto-reply/continuation/work-dispatch.finalization-1.test.ts src/auto-reply/continuation/work-dispatch.finalization-2.test.ts src/auto-reply/continuation/work-dispatch.parent-lineage-and-restart.test.ts src/auto-reply/continuation/work-dispatch.retry-exhaustion.test.ts src/auto-reply/continuation/work-dispatch.test.ts; do
  log="$EV/$(basename "$f").log"
  CI=true OPENCLAW_VITEST_RUNTIME=node systemd-run --user --scope -p CPUQuota=200% --quiet -- oc-focused --worktree "$tree" "$f" > "$log" 2>&1
  echo "$(date -u +%TZ) $(sed 's/\x1b\[[0-9;]*m//g' "$log" | grep -E '^VERDICT' | tail -1) $f"
done | tee "$EV/summary.txt"
echo CONSUMERS-DONE >> "$EV/summary.txt"
