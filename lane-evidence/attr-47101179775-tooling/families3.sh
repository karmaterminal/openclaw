#!/usr/bin/env bash
# F7b inverse control: origin URL rewritten to openclaw/openclaw via a private GIT_CONFIG_GLOBAL insteadOf (git remote get-url honors it).
SCRATCH=/tmp/attr-47101179775-udLW8g
until grep -q "FAMILIES2 DONE" $SCRATCH/families2.out 2>/dev/null; do sleep 20; done
echo "families3 start $(date -u +%FT%TZ)"
for wt in head upstream; do
  $SCRATCH/tools/ctl2.sh f7b-upstream-origin-$wt-test_scripts_check-line-cap-ratchet $wt GIT_CONFIG_GLOBAL=$SCRATCH/tools/gitconfig-upstream-origin -- test/scripts/check-line-cap-ratchet.test.ts
done
echo "FAMILIES3 DONE $(date -u +%FT%TZ)"
