#!/usr/bin/env bash
# F9: checkout at a CI-length path (CI: 94 chars; here 120/124) -> larger absolute paths in child env/argv (spawn E2BIG in CI).
SCRATCH=/tmp/attr-47101179775-udLW8g
LONGBASE=$SCRATCH/long/_work/_temp/ci-batch-work-47101179775-1-hosted-batch-005
until grep -q "FAMILIES4 DONE" $SCRATCH/families4.out 2>/dev/null; do sleep 20; done
echo "families5 start $(date -u +%FT%TZ)"
for wt in head upstream; do
  $SCRATCH/tools/ctl2.sh f9-longpath-$wt-test_scripts_vitest-worker-shutdown $LONGBASE/shard-1-compact-small-31-$wt -- test/scripts/vitest-worker-shutdown.test.ts
  $SCRATCH/tools/ctl2.sh f9-longpath-$wt-test_helpers_openclaw-test-instance $LONGBASE/shard-1-compact-small-31-$wt -- test/helpers/openclaw-test-instance.test.ts
done
echo "FAMILIES5 DONE $(date -u +%FT%TZ)"
