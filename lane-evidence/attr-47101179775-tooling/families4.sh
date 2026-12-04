#!/usr/bin/env bash
# BATCH-ONLY check: two more baseline runs at the composite (with the first baseline = 3x) for files no one-input control reproduced.
SCRATCH=/tmp/attr-47101179775-udLW8g
until grep -q "FAMILIES3 DONE" $SCRATCH/families3.out 2>/dev/null; do sleep 20; done
echo "families4 start $(date -u +%FT%TZ)"
for i in 2 3; do
  $SCRATCH/tools/ctl2.sh repeat$i-head-test_helpers_openclaw-test-instance head -- test/helpers/openclaw-test-instance.test.ts
  $SCRATCH/tools/ctl2.sh repeat$i-head-test_scripts_vitest-worker-shutdown head -- test/scripts/vitest-worker-shutdown.test.ts
done
echo "FAMILIES4 DONE $(date -u +%FT%TZ)"
