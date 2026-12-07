#!/usr/bin/env bash
# Sequential control driver for lane classify-yield-wait.
# usage: driver.sh <plan.tsv> <results.tsv>
# plan rows: id<TAB>kind(focused|shard)<TAB>label<TAB>tree<TAB>runtime(bun|ci)<TAB>quota(e.g. 200%)
# One run at a time per driver; every run gets its own systemd --user scope with CPUQuota.
set -u
plan=$1
results=$2
CTL=/home/figs/flesh_beast_best_beast/source/WORKTREES/classify-yield-wait-ctl.2vYo5B
LOGS=$CTL/logs
NODE24=/home/figs/.nvm/versions/node/v24.21.0/bin
FILE=src/gateway/server.subagent-yield-wait-scope.product.test.ts
TARGET='after parking (later turn: false, claimed: false)'
GROUP_JSON=$(cat "$CTL/group-hosted-2.json")
mkdir -p "$LOGS"
[ -s "$results" ] || printf 'id\tkind\tlabel\thead\truntime\tquota\tstart_utc\tend_utc\twall_s\tload_before\tload_after\tload_max\tprobe\tverdict\ttarget_status\ttarget_ms\tcase_ms\tfile_or_slices\tcpu_usage_s\tnr_throttled\tthrottled_s\tlog\n' >"$results"

while IFS=$'\t' read -r id kind label tree rt quota; do
  [[ -z "$id" || "$id" == \#* ]] && continue
  grep -q "^${id}"$'\t' "$results" && continue # resume: skip completed ids
  log=$LOGS/$id.log
  unit=cyw-$id-$$
  head=$(git -C "$tree" rev-parse HEAD)
  if [ "$rt" = ci ]; then envset=(CI=true); else envset=(); fi
  if [ "$kind" = phase ]; then
    inner="CYW_PHASE_FILE='$log.phase' OPENCLAW_TEST_CONSOLE=1 OPENCLAW_LOG_LEVEL=warn oc-focused --worktree '$tree' '$FILE'"
  elif [ "$kind" = focused ]; then
    inner="oc-focused --worktree '$tree' '$FILE'"
  else
    # Exact Mode-B group replay through the CI shard runner, one worker (the runner takes min(inherited, group)).
    inner="cd '$tree' && umask 0022 && env OPENCLAW_NODE_TEST_GROUPS_JSON=\"\$GROUP_JSON\" OPENCLAW_NODE_TEST_PLAN_CONCURRENCY=1 OPENCLAW_VITEST_MAX_WORKERS=1 OPENCLAW_TEST_PROJECTS_PARALLEL=1 OPENCLAW_CI_TEST_RUNTIME_POLICY=node RUNNER_ENVIRONMENT=github-hosted FROZEN_TARGET=false NODE_OPTIONS=--max-old-space-size=8192 OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1 node --import ./scripts/tsx.mjs scripts/ci-run-node-test-shard.mts"
  fi
  start=$(date -u +%Y-%m-%dT%H:%M:%SZ); t0=$(date +%s)
  lb=$(cut -d' ' -f1-3 /proc/loadavg | tr ' ' '/')
  : >"$log.load"
  # Load sampler + runtime probe (which interpreter the scope's processes run).
  (
    probe_done=0
    while :; do
      sleep 15
      cut -d' ' -f1 /proc/loadavg >>"$log.load"
      if [ $probe_done = 0 ] && [ $(( $(date +%s) - t0 )) -ge 45 ]; then
        cg=$(systemctl --user show -p ControlGroup --value "$unit.scope" 2>/dev/null)
        if [ -n "$cg" ] && [ -r "/sys/fs/cgroup$cg/cgroup.procs" ]; then
          tr '\n' ',' </sys/fs/cgroup$cg/cgroup.procs | sed 's/,$//' | xargs -r ps -o comm= -p 2>/dev/null |
            sort | uniq -c | awk '{printf "%s:%s ", $2, $1}' >"$log.probe"
          probe_done=1
        fi
      fi
    done
  ) &
  sampler=$!
  GROUP_JSON=$GROUP_JSON timeout 5400 systemd-run --user --scope -q --unit="$unit" -p CPUQuota="$quota" \
    env -u CI -u GITHUB_ACTIONS -u FORCE_COLOR "${envset[@]}" GROUP_JSON="$GROUP_JSON" PATH="$NODE24:$PATH" \
    bash -c "$inner; rc=\$?; cg=\$(cut -d: -f3 /proc/self/cgroup); echo \"CGSTAT \$(tr '\n' ' ' </sys/fs/cgroup\$cg/cpu.stat)\"; echo \"RUN-RC \$rc\"; exit \$rc" \
    >"$log" 2>&1
  rc=$?
  kill "$sampler" 2>/dev/null; wait "$sampler" 2>/dev/null
  end=$(date -u +%Y-%m-%dT%H:%M:%SZ); wall=$(( $(date +%s) - t0 ))
  la=$(cut -d' ' -f1-3 /proc/loadavg | tr ' ' '/')
  lmax=$(sort -n "$log.load" | tail -1)
  probe=$(cat "$log.probe" 2>/dev/null | sed 's/ $//')
  clean=$(sed -E 's/\x1B\[[0-9;?]*[[:alpha:]~]//g' "$log")
  cgstat=$(grep -m1 '^CGSTAT' <<<"$clean")
  usage=$(sed -nE 's/.*usage_usec ([0-9]+).*/\1/p' <<<"$cgstat"); usage=$(awk -v u="${usage:-0}" 'BEGIN{printf "%.1f", u/1e6}')
  nthr=$(sed -nE 's/.*nr_throttled ([0-9]+).*/\1/p' <<<"$cgstat")
  thr=$(sed -nE 's/.*throttled_usec ([0-9]+).*/\1/p' <<<"$cgstat"); thr=$(awk -v u="${thr:-0}" 'BEGIN{printf "%.1f", u/1e6}')
  # Every case line for the yield-wait file: status + ms, in run order.
  cases=$(grep -E "(✓|×).*server\.subagent-yield-wait-scope\.product\.test\.ts > " <<<"$clean" |
    sed -E 's/.*(✓|×).*test\.ts > (.*) ([0-9]+)ms$/\1|\2|\3/' )
  tline=$(grep -F "$TARGET" <<<"$cases" | head -1)
  tstat=$(cut -d'|' -f1 <<<"$tline"); tms=$(cut -d'|' -f3 <<<"$tline")
  [ "$tstat" = "✓" ] && tstat=pass; [ "$tstat" = "×" ] && tstat=FAIL; [ -z "$tstat" ] && tstat=absent
  cms=$(cut -d'|' -f1,3 <<<"$cases" | sed -e 's/✓|//' -e 's/×|/x/' | paste -sd, -)
  if [ "$kind" != shard ]; then
    verdict=$(grep -m1 -oE '^VERDICT [A-Z-]+( \(routing\))?' <<<"$clean" | cut -d' ' -f2-)
    fos=$(grep -E '^[[:space:]]*Duration' <<<"$clean" | tail -1 | awk '{print $2}')
  else
    nfail=$(grep -cE '^\[shard:[^]]*\] +× ' <<<"$clean")
    endl=$(grep -E '^\[shard:agentic-control-plane-runtime-state-parallel[^]]*\] end \(exit [0-9]+\)' <<<"$clean" | tail -1 | grep -oE 'exit [0-9]+')
    verdict="shard-${endl:-noend}-x${nfail}"
    fos=$(grep -E '^\[shard:[^]]*\][[:space:]]+Tests[[:space:]]' <<<"$clean" | sed -E 's/.*Tests[[:space:]]+//' | paste -sd';' -)
  fi
  [ $rc = 124 ] && verdict="$verdict(timeout)"
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$id" "$kind" "$label" "${head:0:8}" "$rt" "$quota" "$start" "$end" "$wall" "$lb" "$la" "${lmax:-?}" "${probe:-?}" \
    "${verdict:-?}" "$tstat" "${tms:-}" "$cms" "${fos:-}" "$usage" "${nthr:-?}" "$thr" "$log" >>"$results"
done <"$plan"
echo "DRIVER-DONE $plan" >>"$results.done"
