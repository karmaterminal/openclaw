#!/usr/bin/env bash
# F1b: user runtime dir (/run/user/1000) masked in a mount namespace -> no user D-Bus, like the CI pod.
SCRATCH=/tmp/attr-47101179775-udLW8g
until grep -q "FAMILIES DONE" $SCRATCH/families.out 2>/dev/null; do sleep 20; done
echo "families2 start $(date -u +%FT%TZ)"
for wt in head upstream; do
  $SCRATCH/tools/ctl-norun.sh f1b-norunuser-$wt-test_scripts-update-gateway-legacy $wt -- test/scripts-update-gateway-legacy.test.ts
  $SCRATCH/tools/ctl-norun.sh f1b-norunuser-$wt-src_cli_update-cli_update-command-retained-restart $wt -- src/cli/update-cli/update-command-retained-restart.test.ts
done
echo "FAMILIES2 DONE $(date -u +%FT%TZ)"
