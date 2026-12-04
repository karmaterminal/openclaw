# How CI ran `compact-small-dist-2` in run 47289609667 (and how the controls replay it)

Sources: the batch artifact (`artifact/`), the job log (`gh api .../jobs/145028031094/logs`), and the
workflow checkout at the run's own `headSha` `844e500c3ea3abdaca913a2bbbbc49f84b496c8f`:
`tools/openclaw-local-ci-run-batch.sh`, `tools/openclaw-local-ci-runner.sh`,
`scripts/lib/shard-execution/compact-plan.mjs`, `tools/openclaw-local-ci-build-matrix.mjs`.

## Worker and runtime

| fact                                            | value                                                                                                                                                                                                                                                                                                                                                                                                                                                          | source                                                              |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| runner                                          | `oc-8cpu-32gb-dx6fd-runner-gvtjd`, self-hosted ARC pod, Linux X64                                                                                                                                                                                                                                                                                                                                                                                              | `routing-receipt.json` worker                                       |
| pod share                                       | 8 CPUs (cgroup cpu.weight 313), memory.max 32 GiB; host i9-14900KS 32 threads / 187 GB                                                                                                                                                                                                                                                                                                                                                                         | `bundle-resources.json`, `[shard:resource-snapshot]`                |
| Node                                            | **v26.12.1 x64** (`Acquiring 26.12.1 - x64` in the job log; `node=v26.12.1 npm=11.20.0` in `ci-output.log`; the TUI spawned `/home/runner/_work/_tool/node/26.12.1/x64/bin/node`)                                                                                                                                                                                                                                                                              | job log l.265, ci-output l.2739, failure tail of the flood test     |
| pnpm                                            | 12.15.0 via corepack, store `openclaw-local-ci-pnpm-store`, `pnpm_verify_deps_before_run=false`, deps preinstalled (seed install once on the base clone, byte-isolated copy per shard)                                                                                                                                                                                                                                                                         | ci-output l.2740-2746; run-batch.sh seed block                      |
| dist                                            | `requires_dist`: the build job's runtime artifact (`dist`, `dist-runtime`, `packages/ai/dist`) copied in, then pretest build `VITEST=1 OPENCLAW_BUILD_PRIVATE_QA=0 pnpm build` (mode `runtime`, 3m 23.8s, passed), then the runner's `restore_upstream_plugin_discovery` (`rm -rf dist/extensions dist-runtime/extensions`), then the shard runner's own `[test] preparing runtime runtime before Vitest workers` (build-all with tsdown caches reused, 50.7s) | `pretest-build-status.txt`, ci-output l.2688-2760, gate log l.4-170 |
| loadavg at shard start / end (host, 32 threads) | `[5.52, 3.77, 3.15]` / `[5.17, 4.92, 3.99]`                                                                                                                                                                                                                                                                                                                                                                                                                    | `[shard:resource-snapshot]`                                         |
| PSI at start                                    | cpu some avg10=0.00; memory 0.00; io some avg10=0.13                                                                                                                                                                                                                                                                                                                                                                                                           | same                                                                |

## Plan and env the target's shard runner received

The compact bundle is the target's own `createNodeTestShardBundles()` output (Mode-B request:
upstream main validation with `runnerBackend: "github"`, `includeReleaseOnlyRuntimeTests: true`,
`compactNodeJobCap: 130 - 2`). Reproduced from the checkout itself with `tools/print-bundle-plan.mjs`;
**identical at 16d33a13 and 7e596ee0** (`tools/bundle-plan.*.json`):

```json
{
  "shardName": "compact-small-dist-2",
  "checkName": "checks-node-compact-small-dist-2",
  "requiresDist": true,
  "pretestBuildMode": "runtime",
  "planConcurrency": 1,
  "predictedSeconds": 282,
  "groups": [
    {
      "configs": ["test/vitest/vitest.tui-pty.config.ts"],
      "env": {
        "OPENCLAW_TUI_PTY_INCLUDE_LOCAL": "1",
        "OPENCLAW_TUI_PTY_USE_BUILT_CLI": "1",
        "OPENCLAW_VITEST_MAX_WORKERS": "2"
      },
      "shard_name": "core-runtime-tui-pty"
    }
  ]
}
```

`run_one_shard()` (run-batch.sh) exported, in a per-shard `/tmp/oc<digest>/.oc-ci-tmp/sXXX` runtime root:
`HOME`/`OPENCLAW_HOME`/`USERPROFILE` = `<root>/home`, `XDG_*` under `<root>/xdg`, `XDG_RUNTIME_DIR`,
`OPENCLAW_CONFIG_PATH=<root>/config/openclaw.json`, `TMPDIR`/`TMP`/`TEMP`/`RUNNER_TEMP` = `<root>/t`,
`OPENCLAW_TMP_DIR=<root>/openclaw-tmp`, every `GITHUB_*` and `KUBERNETES_*` unset, `OPENCLAW_STATE_DIR` and
`OPENCLAW_PROFILE` unset, `GITHUB_WORKSPACE=<shard copy>`, `OPENCLAW_CI_MODE=test-shard`,
`OPENCLAW_CI_NODE_VERSION=26.12.1`, `OPENCLAW_CI_REPO/SHA`, `OPENCLAW_NODE_TEST_CONFIGS_JSON`,
`OPENCLAW_NODE_TEST_INCLUDE_PATTERNS_JSON=null`, `OPENCLAW_VITEST_SHARD_NAME=compact-small-dist-2`,
`OPENCLAW_CI_SHARD_KIND/GROUP=node-dist`, `OPENCLAW_LOCAL_CI_PREINSTALLED_DEPS=1`, and for the compact bundle:
`OPENCLAW_NODE_TEST_GROUPS_JSON=<groups above>`, `OPENCLAW_NODE_TEST_PLAN_CONCURRENCY=1`,
`OPENCLAW_VITEST_MAX_WORKERS=4` (bundle-resources `workers`; the group's pin 2 lowers it to 2 in the child),
`OPENCLAW_TEST_PROJECTS_PARALLEL=1`, `OPENCLAW_CI_TEST_RUNTIME_POLICY=node`,
`RUNNER_ENVIRONMENT=github-hosted`, `FROZEN_TARGET=false`. `CI=true` is inherited from Actions
(`isCiLikeEnv` → `[shard:resources]` printed, continue-on-failure on).

`run_test_shard()` (runner.sh) added `configure_matrix_shard_resources`: `NODE_OPTIONS=--max-old-space-size=8192`,
`OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS=300000`, `OPENCLAW_VITEST_NO_OUTPUT_RETRY=1`; then
`node --import tsx scripts/ci-run-node-test-shard.mts` (no `pnpm exec`). The shard runner ran one plan at
concurrency 1; the tui-pty config itself is `pool: forks`, `fileParallelism: false`, `maxWorkers: 1`
(`[test] inner parallelism 1`). All 12 `tuiPtyTestFiles` ran: 99 tests, 92 passed, 6 failed, 1 skipped,
381.34s of Vitest, gate 436s.

## Controls (this lane)

`tools/run-shard.sh TREE LABEL RESULTS [INCLUDE_JSON]` sets the same variables (umask 022, Node 26.12.1
from nvm, `NO_COLOR=1 FORCE_COLOR=0`, isolated runtime root, same group JSON, same runner knobs), does the
same `rm -rf dist/extensions dist-runtime/extensions`, and runs the same `scripts/ci-run-node-test-shard.mts`
from a detached worktree at the exact SHA whose `node_modules` is a physical copy of the named deps sentinel
(`cont-v9-sentinel` for 16d33a13, `deps-sentinels/upstream-7e596ee0` for 7e596ee0; `pnpm-lock.yaml` blob
`f180339c…` identical at both SHAs and both sentinels) and whose dist was built by the same
`VITEST=1 OPENCLAW_BUILD_PRIVATE_QA=0 pnpm build`. The focused controls narrow the group with
`includePatterns` (the shard runner writes the include file, the config's `includeFromEnv` consumes it),
which is how a CI include list reaches this config. Each control runs inside
`systemd-run --user --scope -p CPUQuota=300% -p MemoryMax=32G` and logs `/proc/loadavg` before and after.
