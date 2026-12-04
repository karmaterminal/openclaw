#!/usr/bin/env bash
# controls.sh ROUNDS OUTROOT [INCLUDE_JSON]
# Interleaves composite/upstream runs; the leading SHA alternates each round.
set -uo pipefail
ROUNDS=$1; OUT=$2; INCLUDE=${3:-null}
CTRL=/tmp/attr-47289609667-ctrl.0KPNkw
C=$CTRL/composite-16d33a13; U=$CTRL/upstream-7e596ee0
mkdir -p "$OUT"
run() { # tree label
  local tree=$1 label=$2
  echo "[$(date -u +%FT%TZ)] start $label loadavg=$(cat /proc/loadavg)" | tee -a "$OUT/driver.txt"
  systemd-run --user --scope --quiet -p CPUQuota=300% -p MemoryMax=32G -- \
    bash "$CTRL/run-shard.sh" "$tree" "$label" "$OUT/$label" "$INCLUDE" >> "$OUT/driver.txt" 2>&1
  echo "[$(date -u +%FT%TZ)] end $label rc=$? loadavg=$(cat /proc/loadavg)" | tee -a "$OUT/driver.txt"
}
for ((r=1; r<=ROUNDS; r++)); do
  if (( r % 2 == 1 )); then
    run "$C" "r${r}a-composite-16d33a13"; run "$U" "r${r}b-upstream-7e596ee0"
  else
    run "$U" "r${r}a-upstream-7e596ee0"; run "$C" "r${r}b-composite-16d33a13"
  fi
done
echo "[$(date -u +%FT%TZ)] all rounds done" | tee -a "$OUT/driver.txt"
