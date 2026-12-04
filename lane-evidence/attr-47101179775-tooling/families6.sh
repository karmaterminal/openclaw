#!/usr/bin/env bash
# F6b: leaf cgroup memory.high=800M (memory.max unlimited) so isMemoryPressureHigh() sees <=20% headroom
# without Node sizing its heap from a hard cap (the MemoryMax=800M run of update-startup.test.ts died of a V8 heap OOM mid-file).
SCRATCH=/tmp/attr-47101179775-udLW8g
echo "families6 start $(date -u +%FT%TZ)"
for wt in head upstream; do
  CTL_SCOPE_PROPS="-p MemoryHigh=800M" $SCRATCH/tools/ctl2.sh f6b-memhigh800-$wt-src_infra_update-startup $wt -- src/infra/update-startup.test.ts
done
echo "FAMILIES6 DONE $(date -u +%FT%TZ)"
