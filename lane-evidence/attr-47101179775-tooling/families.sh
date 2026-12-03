#!/usr/bin/env bash
# One-input CI-env family controls, serial, after the upstream baseline batch completes.
SCRATCH=/tmp/attr-47101179775-udLW8g; OPEN=/tmp/attr-47101179775-open-FSXnBk; N26=/home/figs/.nvm/versions/node/v26.12.1/bin
CTL=$SCRATCH/tools/ctl2.sh; CTLNS=$SCRATCH/tools/ctl-ns.sh
until grep -q "BATCH DONE base-upstream" $SCRATCH/batch-upstream.out 2>/dev/null; do sleep 20; done
echo "families start $(date -u +%FT%TZ)"
for wt in head upstream; do
  # F1 no user D-Bus (pod has none): busctl --user cannot connect
  $CTL f1-nodbus-$wt-test_scripts-update-gateway-legacy $wt XDG_RUNTIME_DIR=/nonexistent-attr DBUS_SESSION_BUS_ADDRESS= -- test/scripts-update-gateway-legacy.test.ts
  $CTL f1-nodbus-$wt-src_cli_update-cli_update-command-retained-restart $wt XDG_RUNTIME_DIR=/nonexistent-attr DBUS_SESSION_BUS_ADDRESS= -- src/cli/update-cli/update-command-retained-restart.test.ts
  # F2 CI=true with no bun on PATH: resolvePinnedBun returns bare "bun"
  $CTL f2-ci-$wt-test_scripts_bun-standalone-codegen $wt CI=true -- test/scripts/bun-standalone-codegen.test.ts
  $CTL f2-ci-$wt-src_infra_update-retained-runtime-imports.process $wt CI=true -- src/infra/update-retained-runtime-imports.process.test.ts
  # F3 PATH without setfacl (runner image has no acl package)
  $CTL f3-noacl-$wt-src_infra_package-update-permission-drift $wt PATH=$N26:$SCRATCH/tools/path-noacl -- src/infra/package-update-permission-drift.test.ts
  # F4 /etc/profile.d masked (login bash exports no PATH)
  $CTLNS f4-profiled-$wt-src_infra_shell-env $wt -- src/infra/shell-env.test.ts
  # F5 Node from a tool-cache path (setup-node), not a version manager: no auto NODE_EXTRA_CA_CERTS, no respawn
  CTL_PATH_PREFIX=$SCRATCH/tools/toolcache/node/26.12.1/x64/bin $CTL f5-toolcache-node-$wt-src_cli_help-exit.process $wt NVM_DIR= -- src/cli/help-exit.process.test.ts
  # F7 origin URL = openclaw/openclaw (inverse control: fork origin is the mechanism)
  $CTL f7-upstream-origin-$wt-test_scripts_check-line-cap-ratchet $wt GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.url GIT_CONFIG_VALUE_0=https://github.com/openclaw/openclaw.git -- test/scripts/check-line-cap-ratchet.test.ts
  # F8 checkout under a 0777 non-sticky ancestor (/home/runner on the runner image)
  $CTL f8-open-ancestor-$wt-test_helpers_openclaw-test-instance $OPEN/wt-$wt -- test/helpers/openclaw-test-instance.test.ts
  $CTL f8-open-ancestor-$wt-test_scripts_vitest-worker-shutdown $OPEN/wt-$wt -- test/scripts/vitest-worker-shutdown.test.ts
  # F6 cgroup memory pressure (isMemoryPressureHigh): MemoryMax=800M, swap allowed
  for f in src/infra/update-startup-schedule.test.ts src/infra/update-startup-cached.test.ts src/infra/update-startup.campaign-apply-error.test.ts src/infra/update-startup.test.ts; do
    lbl="f6-mem800-$wt-$(echo "$f" | tr '/' '_' | sed 's/\.test\.ts$//')"
    CTL_SCOPE_PROPS="-p MemoryMax=800M" $CTL "$lbl" $wt -- "$f"
  done
done
echo "FAMILIES DONE $(date -u +%FT%TZ)"
