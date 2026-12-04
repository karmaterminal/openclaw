#!/usr/bin/env bash
# F1c: no user bus AND no booted systemd (/run/systemd masked) -> resolveUnavailableSystemdInspectionReason() returns
#      service-manager-unavailable, whose message lacks the word "unavailable" (CI's 5th red in update-command-retained-restart).
# F10: TMPDIR = a CI-length path (74 chars in CI) -> spawnOwnedVitestProcess() allocates the tooling child's temp root under /tmp
#      (path.join(containingRoot,"oc-vt-XXXXXX") > 58 bytes), so parent and child resolve different port-claim roots.
# F6c: leaf memory.high=800M (pressure input) with the worker heap restored to CI's size (--max-old-space-size=4096;
#      Node caps the heap at 424 MB under an 800M cgroup limit, which crashed the F6/F6b update-startup runs mid-file).
SCRATCH=/tmp/attr-47101179775-udLW8g
CITMP=$SCRATCH/long/_work/_temp/ci-batch-work-47101179775-1-hosted-batch-005/.tmp
until grep -q "FAMILIES6 DONE" $SCRATCH/families6.out 2>/dev/null; do sleep 20; done
echo "families7 start $(date -u +%FT%TZ)"
for wt in head upstream; do
  $SCRATCH/tools/ctl-nosystemd.sh f1c-nosystemd-$wt-src_cli_update-cli_update-command-retained-restart $wt -- src/cli/update-cli/update-command-retained-restart.test.ts
done
for wt in head upstream; do
  $SCRATCH/tools/ctl2.sh f10-citmpdir-$wt-test_helpers_openclaw-test-instance $wt TMPDIR=$CITMP -- test/helpers/openclaw-test-instance.test.ts
  $SCRATCH/tools/ctl2.sh f10-citmpdir-$wt-test_scripts_vitest-worker-shutdown $wt TMPDIR=$CITMP -- test/scripts/vitest-worker-shutdown.test.ts
done
for wt in head upstream; do
  CTL_SCOPE_PROPS="-p MemoryHigh=800M" $SCRATCH/tools/ctl2.sh f6c-memhigh800-heap4g-$wt-src_infra_update-startup $wt NODE_OPTIONS=--max-old-space-size=4096 -- src/infra/update-startup.test.ts
done
echo "FAMILIES7 DONE $(date -u +%FT%TZ)"
