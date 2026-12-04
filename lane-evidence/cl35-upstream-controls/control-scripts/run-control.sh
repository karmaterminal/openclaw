#!/usr/bin/env bash
# run-control.sh LABEL WT FILE [--hog GIB] [--no-memmax] [--path PATH] [--env K=V]...
# One focused control: oc-focused (planner-routed, --maxWorkers=1) inside
#   systemd-run --user --scope -p CPUQuota=200% [-p MemoryMax=32G]
# with Node 26.12.1 first on PATH, OPENCLAW_VITEST_RUNTIME=node, umask 022, NO_COLOR=1 FORCE_COLOR=0.
# A watcher samples the scope's cgroup.procs (exe realpaths = runtime proof) and memory.current.
# Optional --hog N: an anonymous N GiB allocation held in the SAME scope for the whole run.
set -uo pipefail
CTL=$(cd "$(dirname "$0")" && pwd)
label=$1; wt=$2; file=$3; shift 3
hog=0; memmax=1; pathov=""; extra=()
while (($#)); do case "$1" in --hog) hog=$2; shift 2;; --no-memmax) memmax=0; shift;; --path) pathov=$2; shift 2;; --env) extra+=("$2"); shift 2;; *) echo "bad arg $1" >&2; exit 2;; esac; done
NODEBIN=/home/figs/.nvm/versions/node/v26.12.1/bin
runs=$CTL/runs; mkdir -p "$runs"
log=$runs/$label.log; meta=$runs/$label.meta; cgfile=$runs/$label.cgroup; ready=$runs/$label.hogready
: >"$meta"; rm -f "$cgfile" "$ready"
sha=$(git -C "$wt" rev-parse HEAD)
{
  echo "label=$label"; echo "sha=$sha"; echo "worktree=$wt"; echo "file=$file"
  echo "start_utc=$(date -u +%FT%TZ)"; echo "loadavg_before=$(cat /proc/loadavg)"
  echo "scope=CPUQuota=200%$( ((memmax)) && echo ' MemoryMax=32G' || echo ' (no MemoryMax)')"; echo "hog_gib=$hog"
  echo "path_override=${pathov:-<none>}"; echo "extra_env=${extra[*]:-<none>}"
  echo "node_on_path=$($NODEBIN/node --version)"; echo "umask_outer=$(umask)"
  echo "host_mem=$(free -b | awk '/^Mem:/{print "total="$2" available="$7}')"
} >>"$meta"
props=(-p CPUQuota=200%); ((memmax)) && props+=(-p MemoryMax=32G)
# watcher
( while [[ ! -s "$cgfile" ]]; do sleep 0.2; done; cg=/sys/fs/cgroup$(cat "$cgfile"); maxcur=0; : >"$runs/$label.exes"
  while [[ -d "$cg" ]]; do
    cur=$(cat "$cg/memory.current" 2>/dev/null || echo 0); (( cur > maxcur )) && maxcur=$cur
    for p in $(cat "$cg/cgroup.procs" 2>/dev/null); do e=$(readlink /proc/$p/exe 2>/dev/null) && echo "$e" >>"$runs/$label.exes"; done
    echo "$maxcur" >"$runs/$label.maxmem"
    sleep 2
  done ) &
watcher=$!
inner='
cut -d: -f3 /proc/self/cgroup >"$1"; cgfile=$1; wt=$2; file=$3; hog=$4; ready=$5; pathov=$6; shift 6
cg=/sys/fs/cgroup$(cat "$cgfile")
hogpid=""
if [[ "$hog" != 0 ]]; then
  python3 -I -c "
import mmap,sys,time,os
n=int(sys.argv[1])<<30; m=mmap.mmap(-1,n,flags=mmap.MAP_PRIVATE|mmap.MAP_ANONYMOUS)
chunk=b\"\\x01\"*(64<<20)
for off in range(0,n,len(chunk)): m[off:off+len(chunk)]=chunk[:min(len(chunk),n-off)]
open(sys.argv[2],\"w\").write(\"ready\\n\")
while True: time.sleep(3600)" "$hog" "$ready" &
  hogpid=$!
  for i in $(seq 1 600); do [[ -s "$ready" ]] && break; sleep 1; done
  echo "hog_ready_after_s=$i hog_pid=$hogpid" >&2
fi
echo "cgroup=$cg memory.max=$(cat $cg/memory.max) memory.current_pre=$(cat $cg/memory.current) $(grep -E "^(anon|inactive_file|active_file) " $cg/memory.stat | tr "\n" " ")" >&2
umask 022
[[ -n "$pathov" ]] && export PATH="$pathov"
(cd "$wt" && node --import ./scripts/tsx.mjs --input-type=module -e "
const hm = await import(\"./src/infra/host-memory.ts\"); const os = await import(\"node:os\");
console.log(\"probe=\"+JSON.stringify({version:process.version,bun:process.versions.bun??null,execPath:process.execPath,uid:process.getuid(),umask:process.umask().toString(8),isMemoryPressureHigh:hm.isMemoryPressureHigh(),processMemory:hm.readProcessMemory(),hostTotal:os.totalmem(),hostFree:os.freemem()}));") >&2
rc=0; oc-focused --worktree "$wt" "$file" || rc=$?
echo "oc_focused_rc=$rc" >&2
[[ -n "$hogpid" ]] && kill "$hogpid" 2>/dev/null
exit $rc
'
systemd-run --user --scope -q "${props[@]}" -- env NO_COLOR=1 FORCE_COLOR=0 OPENCLAW_VITEST_RUNTIME=node "PATH=$NODEBIN:$PATH" "${extra[@]}" \
  bash -c "$inner" _ "$cgfile" "$wt" "$file" "$hog" "$ready" "$pathov" >"$log" 2>&1
rc=$?
sleep 3; kill "$watcher" 2>/dev/null; wait "$watcher" 2>/dev/null
{
  echo "end_utc=$(date -u +%FT%TZ)"; echo "loadavg_after=$(cat /proc/loadavg)"; echo "scope_rc=$rc"
  echo "max_memory_current=$(cat "$runs/$label.maxmem" 2>/dev/null || echo unknown)"; sort -u "$runs/$label.exes" 2>/dev/null | sed 's/^/exe=/' 
  grep -E '^(cgroup=|hog_ready|probe=|oc_focused_rc=|receipt head=|VERDICT )' "$log" | sed 's/^/  /'
  echo "failing_tests:"; sed -n '/^failing-tests:/,/^VERDICT /p' "$log" | grep -E '^ × ' | sed 's/^/  /'
  echo "log=$log"
} >>"$meta"
cat "$meta"
