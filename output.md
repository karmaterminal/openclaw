# output.md — lane `cl35-upstream-controls` (deep-dive-3 F-CF-10)

Upstream controls for Mode-B run 47289609667, shard `compact-large-35`, on composite `16d33a13`. **Evidence only**: no product
change, no PR, no Mode-B dispatch, no deploy. Lane files: this `output.md` and `lane-evidence/cl35-upstream-controls/**`.

## Named refs

| category | ref | full SHA | equality |
| --- | --- | --- | --- |
| product / base (composite, red in CI) | `16d33a13` | `16d33a13897316d4cb92949901f57079fbb988f3` | dispatcher worktree HEAD at start; control worktree `wt-head` detached at it |
| upstream base | `7e596ee0` | `7e596ee06d73f1f11fa12886d4c11f9507e66c86` | control worktree `wt-upstream`; ancestor of the composite |
| fork base (cont-v9) | `151019db` | `151019dbc95e8ee937afd07ba60759cd1ec2d14e` | control worktree `wt-fork`; ancestor of the composite |
| lane branch | `codeagent/cl35-upstream-controls` | published **unchanged** at `16d33a13…` first (local = tracking = `git ls-remote` server, verified), then evidence commits only | — |
| CI / workflow | Mode-B 47289609667 (`openclaw-local-ci.yml`, karmaterminal/openclaw-bootstrap) | workflow `headSha` `844e500c3ea3abdaca913a2bbbbc49f84b496c8f` (`ronan/modeb-pin-844e500c`); product `-f ref=16d33a13897316d4cb92949901f57079fbb988f3` | `gh run view --json headSha` |
| presentation | N/A | N/A | N/A |
| docs / proof | frond-scribe `evidence/gates/modeb-47289609667/RECEIPT.md` | repo HEAD `f235295b8dc4ba7f5b40ee61b732319866abc1c1` when read | read with `gh api` |
| red job artifact | `/home/figs/scribe-archives/receipt-47289609667.DdmW/agg/openclaw-local-ci-batch-local-batch-063-16d33a138973/node-compact-large-35/` | `summary.json` sha `16d33a13…`, rc 1, 12762 passed / 23 failed | local archive |
| dependency tree | `pnpm-lock.yaml` sha256 `15febdc4ab511c01…` **identical at all three SHAs** | hard-linked (`cp -al`, oc-focused's own `--link-deps-from` semantics) from `WORKTREES/cont-v9-sentinel` into each control worktree | the dispatcher's `node_modules` symlink (→ `source/openclaw`, lock `2994ee74…`) was never used |

## CI facts (from the artifact)

- Runner `oc-8cpu-32gb-dx6fd-runner-f47fk`, ARC pod (`in_pod: true`), x86_64 AMD Ryzen 9 5900HX, host 16 CPU / 62 GB,
  **pod `cgroup memory.max` 34359738368 (32 GiB)**, CPU request 8; `=== ENV node=v26.12.1 npm=11.20.0 pnpm=12.15.0`.
- Four plans ran **serially**, each `[test] inner parallelism 1`: unit-fast-2 (09:30:57, 218 s) → infra-storage-state-19
  (09:34:39, 432 s) → infra-system-runtime-2 (09:42:00, 1351 s) → agentic-control-plane-http-plugin-ws (10:04:35…).
- Resource snapshots: start loadavg `8.62 5.16 4.67`, host free 45.1 GB, pod available 32.08 GB (≈ 2.3 GB charged);
  end loadavg `4.4 4.86 5.86`, host free 46.6 GB, pod available 32.79 GB. No memory pressure is visible at either edge.
- All seven test files are byte-identical at `16d33a13`, `7e596ee0`, `151019db`. The only composite diffs in code these tests
  can reach: `src/infra/package-update-lifecycle.ts` (+4/−1 compiler args; not imported by the permission-drift test) and
  `src/infra/worker-cpu.ts` (+7/−1: `prepareWorkerCompilerPolicy(options)`, which only filters compiler flags out of an
  explicit `execArgv`; the pool test passes none). The update-startup, host-memory, worker-task-pool, worker-task-server,
  worker-idle-gc and fixture modules are identical blobs at all three SHAs.

## Step 1 — CI failing tests and first errors

23 rows in 7 files; full record with first-error lines in `lane-evidence/cl35-upstream-controls/ci-failures.md`. In short:

| file | CI failing tests | first error |
| --- | --- | --- |
| `worker-task-pool.memory.test.ts` (unit-fast) | 1: `collects a completed large external payload while keeping the bounded worker warm` | `expected 68301847 to be less than 34747415` (`:45`) |
| `package-update-permission-drift.test.ts` (infra) | 1: `repairs a recursive named-user POSIX ACL` | `spawnSync setfacl ENOENT` (`:124`) |
| `update-retained-runtime-imports.process.test.ts` | 1: `keeps bun late imports …` | `Bun revision verification failed: spawnSync bun ENOENT. Run .github/actions/setup-test-bun before tests.` |
| `update-startup-cached.test.ts` | 1: `re-reads a refreshed telemetry cache on the hourly stable schedule` | `expected null to deeply equal { currentVersion: '1.0.0', … }` |
| `update-startup-schedule.test.ts` | 1: `uses sub-hourly windows, skips clock jumps, and rearms hot schedule changes` | `expected undefined to be 'countdown'` |
| `update-startup.campaign-apply-error.test.ts` | 8 rows (7 titles, one `it.each` split) | `"vi.fn()" … Number of calls: 0`, one `Test timed out in 120000ms`, `Git facts unavailable` |
| `update-startup.test.ts` | 10 | 4× `Test timed out in 120000ms`, `called 2 times, but got 0`, `expected undefined to be 'beta'`, … |

## Step 2 — method and runtime proof

Each control: `oc-focused --worktree <wt> <file>` (openclaw's own planner picks the config: `vitest.infra.config.ts` for the six
infra files, `vitest.unit-fast.config.ts` for the pool test; `--maxWorkers=1`; `umask 0022`; `FORCE_COLOR` unset) with
`NO_COLOR=1 FORCE_COLOR=0 OPENCLAW_VITEST_RUNTIME=node` and `~/.nvm/versions/node/v26.12.1/bin` first on `PATH`, inside
`systemd-run --user --scope -p CPUQuota=200% -p MemoryMax=32G` (leaf `memory.max` read back as 34359738368 in every run).
`cat /proc/loadavg` before and after; a watcher samples the scope's `cgroup.procs` and records every `/proc/<pid>/exe`
plus peak `memory.current`; a probe in the same scope prints `process.version`, `process.versions.bun`, `execPath`,
`isMemoryPressureHigh()` and `readProcessMemory()` just before Vitest. Scripts: `lane-evidence/…/control-scripts/`.

**Runtime proof** (all 45 baseline runs, `runs/baseline/*.meta`): `node_on_path=v26.12.1`; in-scope probe
`{"version":"v26.12.1","bun":null,"execPath":"/home/figs/.nvm/versions/node/v26.12.1/bin/node"}` ×45; the only Node
executable ever seen in any scope's `cgroup.procs` is `/home/figs/.nvm/versions/node/v26.12.1/bin/node` (plus bash, esbuild,
tsc, gawk/perl/unzip/cp from test fixtures). The pinned Bun appears only as a **child the retained-runtime-imports test
itself launches** from its scratch HOME (`/tmp/oc-vt-*/openclaw-test-home-*/.cache/openclaw/bun/…/bin/bun`, 1 per run of
that file), never as the Vitest runtime.

### Baseline (interleaved, rounds 1–3, per file head → upstream; `worker-task-pool.memory` also fork)

| # | label | SHA | file | loadavg before → after | peak memory.current | verdict | failing tests |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `r1-head-pud` | 16d33a13 (composite) | `src/infra/package-update-permission-drift.test.ts` | 0.88 1.17 1.49 → 0.75 1.13 1.47 | 1.17 GiB | PASS [Test Files 1 passed (1); Tests 9 passed (9)] | — |
| 2 | `r1-upstream-pud` | 7e596ee0 (upstream) | `src/infra/package-update-permission-drift.test.ts` | 0.75 1.13 1.47 → 1.51 1.24 1.48 | 6.41 GiB | PASS [Test Files 1 passed (1); Tests 9 passed (9)] | — |
| 3 | `r1-head-urri` | 16d33a13 (composite) | `src/infra/update-retained-runtime-imports.process.test.ts` | 1.51 1.24 1.48 → 1.59 1.31 1.49 | 4.70 GiB | PASS [Test Files 1 passed (1); Tests 3 passed | 1 skipped (4)] | — |
| 4 | `r1-upstream-urri` | 7e596ee0 (upstream) | `src/infra/update-retained-runtime-imports.process.test.ts` | 1.59 1.31 1.49 → 1.73 1.37 1.51 | 5.31 GiB | PASS [Test Files 1 passed (1); Tests 3 passed | 1 skipped (4)] | — |
| 5 | `r1-head-usc` | 16d33a13 (composite) | `src/infra/update-startup-cached.test.ts` | 1.73 1.37 1.51 → 3.62 1.87 1.66 | 6.06 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 8 passed (9)] | re-reads a refreshed telemetry cache on the hourly stable schedule |
| 6 | `r1-upstream-usc` | 7e596ee0 (upstream) | `src/infra/update-startup-cached.test.ts` | 3.62 1.87 1.66 → 2.94 2.20 1.81 | 6.52 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 8 passed (9)] | re-reads a refreshed telemetry cache on the hourly stable schedule |
| 7 | `r1-head-usae` | 16d33a13 (composite) | `src/infra/update-startup.campaign-apply-error.test.ts` | 2.94 2.20 1.81 → 1.26 1.89 1.76 | 1.89 GiB | RED [Test Files 1 failed (1); Tests 8 failed | 2 passed (10)] | scheduled update discovery and application > reports a failed background update check and keeps its next check scheduled<br>scheduled update discovery and application > rediscovers the installation after a returned failure on the next scheduled check<br>scheduled update discovery and application > returns cleanup before slow dev git discovery schedules a campaign<br>scheduled update discovery and application > records and logs sentinel-read failure (SQLITE_READONLY)<br>scheduled update discovery and application > logs stable registry failure without recording a completed check: {"error":"HTTP 503"}<br>scheduled update discovery and application > logs beta registry failure without recording a completed check: {"error":"TypeError: fetch failed"}<br>scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"selector_query_failed"}<br>scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"exact_package_mismatch"} |
| 8 | `r1-upstream-usae` | 7e596ee0 (upstream) | `src/infra/update-startup.campaign-apply-error.test.ts` | 1.26 1.89 1.76 → 2.02 1.90 1.77 | 1.45 GiB | RED [Test Files 1 failed (1); Tests 8 failed | 2 passed (10)] | scheduled update discovery and application > reports a failed background update check and keeps its next check scheduled<br>scheduled update discovery and application > rediscovers the installation after a returned failure on the next scheduled check<br>scheduled update discovery and application > returns cleanup before slow dev git discovery schedules a campaign<br>scheduled update discovery and application > records and logs sentinel-read failure (SQLITE_READONLY)<br>scheduled update discovery and application > logs stable registry failure without recording a completed check: {"error":"HTTP 503"}<br>scheduled update discovery and application > logs beta registry failure without recording a completed check: {"error":"TypeError: fetch failed"}<br>scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"selector_query_failed"}<br>scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"exact_package_mismatch"} |
| 9 | `r1-head-uss` | 16d33a13 (composite) | `src/infra/update-startup-schedule.test.ts` | 2.02 1.90 1.77 → 2.12 1.93 1.79 | 1.55 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 2 passed (3)] | uses sub-hourly windows, skips clock jumps, and rearms hot schedule changes |
| 10 | `r1-upstream-uss` | 7e596ee0 (upstream) | `src/infra/update-startup-schedule.test.ts` | 2.12 1.93 1.79 → 2.57 2.05 1.83 | 1.44 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 2 passed (3)] | uses sub-hourly windows, skips clock jumps, and rearms hot schedule changes |
| 11 | `r1-head-us` | 16d33a13 (composite) | `src/infra/update-startup.test.ts` | 2.57 2.05 1.83 → 1.44 1.23 1.50 | 1.90 GiB | RED [Test Files 1 failed (1); Tests 10 failed | 29 passed (39)] | update-startup > aborts and joins the active commits read before stopping<br>update-startup > aborts and joins the active catalog read before stopping<br>update-startup > schedules enabled dev git checks hourly<br>update-startup > uses current config for scheduled update and catalog checks<br>update-startup > drains stopped discovery before a replacement scheduler<br>update-startup > does not publish triage from a stopped scheduler over a newer restart<br>update-startup > defers stable auto-update until rollout window is due<br>update-startup > ends a held stable campaign when its replacement target is not yet due<br>update-startup > uses the remaining stored TTL after a fresh startup check when adoption is unchanged<br>update-startup > uses the remaining stored TTL after a fresh startup check when adoption is failed |
| 12 | `r1-upstream-us` | 7e596ee0 (upstream) | `src/infra/update-startup.test.ts` | 1.44 1.23 1.50 → 1.56 1.30 1.40 | 2.11 GiB | RED [Test Files 1 failed (1); Tests 10 failed | 29 passed (39)] | update-startup > aborts and joins the active commits read before stopping<br>update-startup > aborts and joins the active catalog read before stopping<br>update-startup > schedules enabled dev git checks hourly<br>update-startup > uses current config for scheduled update and catalog checks<br>update-startup > drains stopped discovery before a replacement scheduler<br>update-startup > does not publish triage from a stopped scheduler over a newer restart<br>update-startup > defers stable auto-update until rollout window is due<br>update-startup > ends a held stable campaign when its replacement target is not yet due<br>update-startup > uses the remaining stored TTL after a fresh startup check when adoption is unchanged<br>update-startup > uses the remaining stored TTL after a fresh startup check when adoption is failed |
| 13 | `r1-head-wtpm` | 16d33a13 (composite) | `src/infra/worker-task-pool.memory.test.ts` | 1.56 1.30 1.40 → 1.25 1.24 1.38 | 1.13 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 1 passed (2)] | collects a completed large external payload while keeping the bounded worker warm |
| 14 | `r1-upstream-wtpm` | 7e596ee0 (upstream) | `src/infra/worker-task-pool.memory.test.ts` | 1.25 1.24 1.38 → 1.31 1.26 1.39 | 1.14 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 15 | `r1-fork-wtpm` | 151019db (fork) | `src/infra/worker-task-pool.memory.test.ts` | 1.31 1.26 1.39 → 2.39 1.57 1.48 | 6.42 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 16 | `r2-head-pud` | 16d33a13 (composite) | `src/infra/package-update-permission-drift.test.ts` | 2.39 1.57 1.48 → 2.00 1.53 1.47 | 1.34 GiB | PASS [Test Files 1 passed (1); Tests 9 passed (9)] | — |
| 17 | `r2-upstream-pud` | 7e596ee0 (upstream) | `src/infra/package-update-permission-drift.test.ts` | 2.00 1.53 1.47 → 1.86 1.52 1.47 | 1.79 GiB | PASS [Test Files 1 passed (1); Tests 9 passed (9)] | — |
| 18 | `r2-head-urri` | 16d33a13 (composite) | `src/infra/update-retained-runtime-imports.process.test.ts` | 1.86 1.52 1.47 → 1.94 1.57 1.49 | 4.96 GiB | PASS [Test Files 1 passed (1); Tests 3 passed | 1 skipped (4)] | — |
| 19 | `r2-upstream-urri` | 7e596ee0 (upstream) | `src/infra/update-retained-runtime-imports.process.test.ts` | 1.94 1.57 1.49 → 2.56 1.76 1.55 | 4.68 GiB | PASS [Test Files 1 passed (1); Tests 3 passed | 1 skipped (4)] | — |
| 20 | `r2-head-usc` | 16d33a13 (composite) | `src/infra/update-startup-cached.test.ts` | 2.56 1.76 1.55 → 2.15 1.75 1.55 | 1.88 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 8 passed (9)] | re-reads a refreshed telemetry cache on the hourly stable schedule |
| 21 | `r2-upstream-usc` | 7e596ee0 (upstream) | `src/infra/update-startup-cached.test.ts` | 2.15 1.75 1.55 → 1.98 1.74 1.55 | 1.58 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 8 passed (9)] | re-reads a refreshed telemetry cache on the hourly stable schedule |
| 22 | `r2-head-usae` | 16d33a13 (composite) | `src/infra/update-startup.campaign-apply-error.test.ts` | 1.98 1.74 1.55 → 1.41 1.60 1.53 | 1.38 GiB | RED [Test Files 1 failed (1); Tests 8 failed | 2 passed (10)] | scheduled update discovery and application > reports a failed background update check and keeps its next check scheduled<br>scheduled update discovery and application > rediscovers the installation after a returned failure on the next scheduled check<br>scheduled update discovery and application > returns cleanup before slow dev git discovery schedules a campaign<br>scheduled update discovery and application > records and logs sentinel-read failure (SQLITE_READONLY)<br>scheduled update discovery and application > logs stable registry failure without recording a completed check: {"error":"HTTP 503"}<br>scheduled update discovery and application > logs beta registry failure without recording a completed check: {"error":"TypeError: fetch failed"}<br>scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"selector_query_failed"}<br>scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"exact_package_mismatch"} |
| 23 | `r2-upstream-usae` | 7e596ee0 (upstream) | `src/infra/update-startup.campaign-apply-error.test.ts` | 1.41 1.60 1.53 → 0.48 1.08 1.34 | 1.39 GiB | RED [Test Files 1 failed (1); Tests 8 failed | 2 passed (10)] | scheduled update discovery and application > reports a failed background update check and keeps its next check scheduled<br>scheduled update discovery and application > rediscovers the installation after a returned failure on the next scheduled check<br>scheduled update discovery and application > returns cleanup before slow dev git discovery schedules a campaign<br>scheduled update discovery and application > records and logs sentinel-read failure (SQLITE_READONLY)<br>scheduled update discovery and application > logs stable registry failure without recording a completed check: {"error":"HTTP 503"}<br>scheduled update discovery and application > logs beta registry failure without recording a completed check: {"error":"TypeError: fetch failed"}<br>scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"selector_query_failed"}<br>scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"exact_package_mismatch"} |
| 24 | `r2-head-uss` | 16d33a13 (composite) | `src/infra/update-startup-schedule.test.ts` | 0.48 1.08 1.34 → 0.83 1.12 1.35 | 1.65 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 2 passed (3)] | uses sub-hourly windows, skips clock jumps, and rearms hot schedule changes |
| 25 | `r2-upstream-uss` | 7e596ee0 (upstream) | `src/infra/update-startup-schedule.test.ts` | 0.83 1.12 1.35 → 0.95 1.13 1.35 | 1.63 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 2 passed (3)] | uses sub-hourly windows, skips clock jumps, and rearms hot schedule changes |
| 26 | `r2-head-us` | 16d33a13 (composite) | `src/infra/update-startup.test.ts` | 0.95 1.13 1.35 → 0.48 0.63 1.03 | 1.97 GiB | RED [Test Files 1 failed (1); Tests 10 failed | 29 passed (39)] | update-startup > aborts and joins the active commits read before stopping<br>update-startup > aborts and joins the active catalog read before stopping<br>update-startup > schedules enabled dev git checks hourly<br>update-startup > uses current config for scheduled update and catalog checks<br>update-startup > drains stopped discovery before a replacement scheduler<br>update-startup > does not publish triage from a stopped scheduler over a newer restart<br>update-startup > defers stable auto-update until rollout window is due<br>update-startup > ends a held stable campaign when its replacement target is not yet due<br>update-startup > uses the remaining stored TTL after a fresh startup check when adoption is unchanged<br>update-startup > uses the remaining stored TTL after a fresh startup check when adoption is failed |
| 27 | `r2-upstream-us` | 7e596ee0 (upstream) | `src/infra/update-startup.test.ts` | 0.48 0.63 1.03 → 1.73 0.80 0.88 | 1.79 GiB | RED [Test Files 1 failed (1); Tests 10 failed | 29 passed (39)] | update-startup > aborts and joins the active commits read before stopping<br>update-startup > aborts and joins the active catalog read before stopping<br>update-startup > schedules enabled dev git checks hourly<br>update-startup > uses current config for scheduled update and catalog checks<br>update-startup > drains stopped discovery before a replacement scheduler<br>update-startup > does not publish triage from a stopped scheduler over a newer restart<br>update-startup > defers stable auto-update until rollout window is due<br>update-startup > ends a held stable campaign when its replacement target is not yet due<br>update-startup > uses the remaining stored TTL after a fresh startup check when adoption is unchanged<br>update-startup > uses the remaining stored TTL after a fresh startup check when adoption is failed |
| 28 | `r2-head-wtpm` | 16d33a13 (composite) | `src/infra/worker-task-pool.memory.test.ts` | 1.73 0.80 0.88 → 1.41 0.77 0.87 | 1.03 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 29 | `r2-upstream-wtpm` | 7e596ee0 (upstream) | `src/infra/worker-task-pool.memory.test.ts` | 1.62 0.83 0.89 → 1.47 0.84 0.89 | 1.15 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 30 | `r2-fork-wtpm` | 151019db (fork) | `src/infra/worker-task-pool.memory.test.ts` | 1.47 0.84 0.89 → 1.50 0.88 0.91 | 1.09 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 1 passed (2)] | collects a completed large external payload while keeping the bounded worker warm |
| 31 | `r3-head-pud` | 16d33a13 (composite) | `src/infra/package-update-permission-drift.test.ts` | 1.50 0.88 0.91 → 1.49 0.90 0.91 | 1.05 GiB | PASS [Test Files 1 passed (1); Tests 9 passed (9)] | — |
| 32 | `r3-upstream-pud` | 7e596ee0 (upstream) | `src/infra/package-update-permission-drift.test.ts` | 1.49 0.90 0.91 → 1.46 0.92 0.92 | 1.07 GiB | PASS [Test Files 1 passed (1); Tests 9 passed (9)] | — |
| 33 | `r3-head-urri` | 16d33a13 (composite) | `src/infra/update-retained-runtime-imports.process.test.ts` | 1.46 0.92 0.92 → 2.58 1.24 1.03 | 4.98 GiB | PASS [Test Files 1 passed (1); Tests 3 passed | 1 skipped (4)] | — |
| 34 | `r3-upstream-urri` | 7e596ee0 (upstream) | `src/infra/update-retained-runtime-imports.process.test.ts` | 2.58 1.24 1.03 → 2.33 1.30 1.05 | 4.94 GiB | PASS [Test Files 1 passed (1); Tests 3 passed | 1 skipped (4)] | — |
| 35 | `r3-head-usc` | 16d33a13 (composite) | `src/infra/update-startup-cached.test.ts` | 2.33 1.30 1.05 → 2.37 1.41 1.10 | 1.58 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 8 passed (9)] | re-reads a refreshed telemetry cache on the hourly stable schedule |
| 36 | `r3-upstream-usc` | 7e596ee0 (upstream) | `src/infra/update-startup-cached.test.ts` | 2.37 1.41 1.10 → 2.11 1.42 1.11 | 1.49 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 8 passed (9)] | re-reads a refreshed telemetry cache on the hourly stable schedule |
| 37 | `r3-head-usae` | 16d33a13 (composite) | `src/infra/update-startup.campaign-apply-error.test.ts` | 2.11 1.42 1.11 → 2.03 1.60 1.22 | 1.34 GiB | RED [Test Files 1 failed (1); Tests 8 failed | 2 passed (10)] | scheduled update discovery and application > reports a failed background update check and keeps its next check scheduled<br>scheduled update discovery and application > rediscovers the installation after a returned failure on the next scheduled check<br>scheduled update discovery and application > returns cleanup before slow dev git discovery schedules a campaign<br>scheduled update discovery and application > records and logs sentinel-read failure (SQLITE_READONLY)<br>scheduled update discovery and application > logs stable registry failure without recording a completed check: {"error":"HTTP 503"}<br>scheduled update discovery and application > logs beta registry failure without recording a completed check: {"error":"TypeError: fetch failed"}<br>scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"selector_query_failed"}<br>scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"exact_package_mismatch"} |
| 38 | `r3-upstream-usae` | 7e596ee0 (upstream) | `src/infra/update-startup.campaign-apply-error.test.ts` | 2.03 1.60 1.22 → 1.55 1.53 1.24 | 1.35 GiB | RED [Test Files 1 failed (1); Tests 8 failed | 2 passed (10)] | scheduled update discovery and application > reports a failed background update check and keeps its next check scheduled<br>scheduled update discovery and application > rediscovers the installation after a returned failure on the next scheduled check<br>scheduled update discovery and application > returns cleanup before slow dev git discovery schedules a campaign<br>scheduled update discovery and application > records and logs sentinel-read failure (SQLITE_READONLY)<br>scheduled update discovery and application > logs stable registry failure without recording a completed check: {"error":"HTTP 503"}<br>scheduled update discovery and application > logs beta registry failure without recording a completed check: {"error":"TypeError: fetch failed"}<br>scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"selector_query_failed"}<br>scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"exact_package_mismatch"} |
| 39 | `r3-head-uss` | 16d33a13 (composite) | `src/infra/update-startup-schedule.test.ts` | 1.55 1.53 1.24 → 1.68 1.56 1.26 | 1.55 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 2 passed (3)] | uses sub-hourly windows, skips clock jumps, and rearms hot schedule changes |
| 40 | `r3-upstream-uss` | 7e596ee0 (upstream) | `src/infra/update-startup-schedule.test.ts` | 1.68 1.56 1.26 → 1.69 1.57 1.27 | 1.63 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 2 passed (3)] | uses sub-hourly windows, skips clock jumps, and rearms hot schedule changes |
| 41 | `r3-head-us` | 16d33a13 (composite) | `src/infra/update-startup.test.ts` | 1.69 1.57 1.27 → 1.59 1.68 1.45 | 1.95 GiB | RED [Test Files 1 failed (1); Tests 10 failed | 29 passed (39)] | update-startup > aborts and joins the active commits read before stopping<br>update-startup > aborts and joins the active catalog read before stopping<br>update-startup > schedules enabled dev git checks hourly<br>update-startup > uses current config for scheduled update and catalog checks<br>update-startup > drains stopped discovery before a replacement scheduler<br>update-startup > does not publish triage from a stopped scheduler over a newer restart<br>update-startup > defers stable auto-update until rollout window is due<br>update-startup > ends a held stable campaign when its replacement target is not yet due<br>update-startup > uses the remaining stored TTL after a fresh startup check when adoption is unchanged<br>update-startup > uses the remaining stored TTL after a fresh startup check when adoption is failed |
| 42 | `r3-upstream-us` | 7e596ee0 (upstream) | `src/infra/update-startup.test.ts` | 1.59 1.68 1.45 → 1.69 1.53 1.46 | 1.97 GiB | RED [Test Files 1 failed (1); Tests 10 failed | 29 passed (39)] | update-startup > aborts and joins the active commits read before stopping<br>update-startup > aborts and joins the active catalog read before stopping<br>update-startup > schedules enabled dev git checks hourly<br>update-startup > uses current config for scheduled update and catalog checks<br>update-startup > drains stopped discovery before a replacement scheduler<br>update-startup > does not publish triage from a stopped scheduler over a newer restart<br>update-startup > defers stable auto-update until rollout window is due<br>update-startup > ends a held stable campaign when its replacement target is not yet due<br>update-startup > uses the remaining stored TTL after a fresh startup check when adoption is unchanged<br>update-startup > uses the remaining stored TTL after a fresh startup check when adoption is failed |
| 43 | `r3-head-wtpm` | 16d33a13 (composite) | `src/infra/worker-task-pool.memory.test.ts` | 1.69 1.53 1.46 → 1.76 1.55 1.47 | 1.05 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 44 | `r3-upstream-wtpm` | 7e596ee0 (upstream) | `src/infra/worker-task-pool.memory.test.ts` | 1.76 1.55 1.47 → 1.80 1.58 1.48 | 1.14 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 45 | `r3-fork-wtpm` | 151019db (fork) | `src/infra/worker-task-pool.memory.test.ts` | 1.80 1.58 1.48 → 1.85 1.60 1.49 | 1.07 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |

Aggregate per file × SHA (CI names compared title-for-title with `ci-failures.md`):

| file | SHA | runs | red | verdicts | failing names (count/runs) | CI names reproduced |
| --- | --- | --- | --- | --- | --- | --- |
| `src/infra/package-update-permission-drift.test.ts` | 16d33a13 (composite) | 3 | 0 | PASS PASS PASS | — | 0/1 (missing: publication permission drift > repairs a recursive named-user POSIX ACL) |
| `src/infra/package-update-permission-drift.test.ts` | 7e596ee0 (upstream) | 3 | 0 | PASS PASS PASS | — | 0/1 (missing: publication permission drift > repairs a recursive named-user POSIX ACL) |
| `src/infra/update-retained-runtime-imports.process.test.ts` | 16d33a13 (composite) | 3 | 0 | PASS PASS PASS | — | 0/1 (missing: keeps bun late imports on the old generation through replacement and CLI teardown) |
| `src/infra/update-retained-runtime-imports.process.test.ts` | 7e596ee0 (upstream) | 3 | 0 | PASS PASS PASS | — | 0/1 (missing: keeps bun late imports on the old generation through replacement and CLI teardown) |
| `src/infra/update-startup-cached.test.ts` | 16d33a13 (composite) | 3 | 3 | RED RED RED | re-reads a refreshed telemetry cache on the hourly stable schedule (3/3) | 1/1 |
| `src/infra/update-startup-cached.test.ts` | 7e596ee0 (upstream) | 3 | 3 | RED RED RED | re-reads a refreshed telemetry cache on the hourly stable schedule (3/3) | 1/1 |
| `src/infra/update-startup.campaign-apply-error.test.ts` | 16d33a13 (composite) | 3 | 3 | RED RED RED | scheduled update discovery and application > reports a failed background update check and keeps its next check scheduled (3/3)<br>scheduled update discovery and application > rediscovers the installation after a returned failure on the next scheduled check (3/3)<br>scheduled update discovery and application > returns cleanup before slow dev git discovery schedules a campaign (3/3)<br>scheduled update discovery and application > records and logs sentinel-read failure (SQLITE_READONLY) (3/3)<br>scheduled update discovery and application > logs stable registry failure without recording a completed check: {"error":"HTTP 503"} (3/3)<br>scheduled update discovery and application > logs beta registry failure without recording a completed check: {"error":"TypeError: fetch failed"} (3/3)<br>scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"selector_query_failed"} (3/3)<br>scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"exact_package_mismatch"} (3/3) | 8/8 |
| `src/infra/update-startup.campaign-apply-error.test.ts` | 7e596ee0 (upstream) | 3 | 3 | RED RED RED | scheduled update discovery and application > reports a failed background update check and keeps its next check scheduled (3/3)<br>scheduled update discovery and application > rediscovers the installation after a returned failure on the next scheduled check (3/3)<br>scheduled update discovery and application > returns cleanup before slow dev git discovery schedules a campaign (3/3)<br>scheduled update discovery and application > records and logs sentinel-read failure (SQLITE_READONLY) (3/3)<br>scheduled update discovery and application > logs stable registry failure without recording a completed check: {"error":"HTTP 503"} (3/3)<br>scheduled update discovery and application > logs beta registry failure without recording a completed check: {"error":"TypeError: fetch failed"} (3/3)<br>scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"selector_query_failed"} (3/3)<br>scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"exact_package_mismatch"} (3/3) | 8/8 |
| `src/infra/update-startup-schedule.test.ts` | 16d33a13 (composite) | 3 | 3 | RED RED RED | uses sub-hourly windows, skips clock jumps, and rearms hot schedule changes (3/3) | 1/1 |
| `src/infra/update-startup-schedule.test.ts` | 7e596ee0 (upstream) | 3 | 3 | RED RED RED | uses sub-hourly windows, skips clock jumps, and rearms hot schedule changes (3/3) | 1/1 |
| `src/infra/update-startup.test.ts` | 16d33a13 (composite) | 3 | 3 | RED RED RED | update-startup > aborts and joins the active commits read before stopping (3/3)<br>update-startup > aborts and joins the active catalog read before stopping (3/3)<br>update-startup > schedules enabled dev git checks hourly (3/3)<br>update-startup > uses current config for scheduled update and catalog checks (3/3)<br>update-startup > drains stopped discovery before a replacement scheduler (3/3)<br>update-startup > does not publish triage from a stopped scheduler over a newer restart (3/3)<br>update-startup > defers stable auto-update until rollout window is due (3/3)<br>update-startup > ends a held stable campaign when its replacement target is not yet due (3/3)<br>update-startup > uses the remaining stored TTL after a fresh startup check when adoption is unchanged (3/3)<br>update-startup > uses the remaining stored TTL after a fresh startup check when adoption is failed (3/3) | 10/10 |
| `src/infra/update-startup.test.ts` | 7e596ee0 (upstream) | 3 | 3 | RED RED RED | update-startup > aborts and joins the active commits read before stopping (3/3)<br>update-startup > aborts and joins the active catalog read before stopping (3/3)<br>update-startup > schedules enabled dev git checks hourly (3/3)<br>update-startup > uses current config for scheduled update and catalog checks (3/3)<br>update-startup > drains stopped discovery before a replacement scheduler (3/3)<br>update-startup > does not publish triage from a stopped scheduler over a newer restart (3/3)<br>update-startup > defers stable auto-update until rollout window is due (3/3)<br>update-startup > ends a held stable campaign when its replacement target is not yet due (3/3)<br>update-startup > uses the remaining stored TTL after a fresh startup check when adoption is unchanged (3/3)<br>update-startup > uses the remaining stored TTL after a fresh startup check when adoption is failed (3/3) | 10/10 |
| `src/infra/worker-task-pool.memory.test.ts` | 16d33a13 (composite) | 3 | 1 | RED PASS PASS | collects a completed large external payload while keeping the bounded worker warm (1/3) | 1/1 |
| `src/infra/worker-task-pool.memory.test.ts` | 7e596ee0 (upstream) | 3 | 0 | PASS PASS PASS | — | 0/1 (missing: collects a completed large external payload while keeping the bounded worker warm) |
| `src/infra/worker-task-pool.memory.test.ts` | 151019db (fork) | 3 | 1 | PASS RED PASS | collects a completed large external payload while keeping the bounded worker warm (1/3) | 1/1 |

## Step 3 — environment causes, each shown at both SHAs

### A. `update-startup-cached`, `update-startup-schedule`, `update-startup.campaign-apply-error`, `update-startup` — finite leaf `memory.max`

**Exact cause** (`lane-evidence/…/mechanism-update-startup.md`): a finite leaf-cgroup `memory.max` (the pod: 32 GiB) combined
with the update fixture's host-memory mock. `src/infra/update-fixture.test-support.ts` (`resetUpdateFixtureModules`, every
`update-startup*` `beforeEach`) sets `os.freemem()` and `os.totalmem()` to 1 GiB ("routine update fixtures start healthy").
`src/infra/host-memory.ts` `readLeafCgroupMemory` then takes `if (limitBytes > os.totalmem()) availableBytes = os.freemem()`
(32 GiB > 1 GiB), so `availableBytes = 1 GiB ≤ 0.2 × 32 GiB` and `isMemoryPressureHigh()` returns `true` on the **leaf branch**
(`host-memory.ts:119-125`); `update-startup-scheduler.ts:45` (`check`) and `:82` (`checkRemoteCatalog`) return `60_000` without
running, which produces exactly CI's assertions (0 calls, no campaign, null cache, 120 s timeouts). Without a finite limit
`limitBytes` is `Infinity`, the leaf branch is skipped, the host branch compares the mocked 1 GiB ≤ 0.2 × 1 GiB → false, and no
ancestor here carries a limit → the checks run. **No memory pressure is involved**: the scope held ~1.5–2 GB of 32 GiB in every
red run, and the pre-Vitest probe (no mock) read `isMemoryPressureHigh=false, availableBytes≈34.3e9`.

Proof: instrumented copy `wt-diag` (uncommitted `console.error`, patch in `runs/diag/diag-instrumentation.patch`, never used
for counted runs) under `MemoryMax=32G`: the Vitest worker logged
`result=leaf limitBytes=34359738368 availableBytes=1073741824 freemem=1073741824 totalmem=1073741824` and
`[DIAG update.check] pressure=true` right before the CI test name failed (`runs/diag/diag1-head-schedule-memmax.log`).

Both halves are upstream: the mock from #200180 (2026-11-25), the `limit > totalmem` branch from #206308 (2026-11-27); both are
in `7e596ee0` and byte-identical at all three SHAs. ARC pods always carry a finite `memory.max`, GitHub-hosted runners and
developer shells do not, which is why only Mode-B sees it and why the same four files were red in 47101179775 too. The earlier
attribution's `MemoryHigh=800M` reproduction reached the same early return by real headroom loss; its stated uncertainty ("the
pods' own memory.max was 32 GiB") is resolved: the 32 GiB limit itself is the input.

- Reproduces at both SHAs under the CI-like scope: **3/3 RED at `16d33a13` and 3/3 RED at `7e596ee0` for all four files**, with
  the CI titles reproduced 1/1, 1/1, 8/8 and 10/10 (table above).
- Green without it (same scope minus `MemoryMax`): **PASS 1/1 for each of the four files at `16d33a13` (9/9, 10/10, 3/3, 39/39 tests) and PASS 1/1 for each at `7e596ee0` (same counts)**; plus the earlier probe runs on `update-startup-schedule` at `16d33a13`: no-MemoryMax PASS 1/1, MemoryMax RED 3/3 (`runs/diag/`). The class rests on this demonstrated difference: same scope, same SHA, same Node, only the leaf limit toggled.

### B. `package-update-permission-drift` — no `setfacl` on the runner image

The test calls `execFileSync("setfacl", ["-R","-m","u:65534:rwX", root])` (`:124`); the pod has no `acl` package →
`spawnSync setfacl ENOENT`. Control: `PATH` = Node 26.12.1 bin + a shim of `/usr/bin` etc. without `setfacl`/`getfacl`/`chacl`,
`MemoryMax=32G` kept: **RED 1/1 at `16d33a13` and RED 1/1 at `7e596ee0`, same single title `repairs a recursive named-user POSIX ACL`, same first error `Error: spawnSync setfacl ENOENT`**. Baseline with `setfacl` present: PASS 3/3 at both SHAs.

### C. `update-retained-runtime-imports.process` — `CI=true` with no Bun on `PATH`

`scripts/lib/pinned-bun.mts` `resolvePinnedBun` returns the bare command `bun` whenever `CI` is set (`isCiEnvironment`),
instead of staging the pinned fork under `~/.cache/openclaw/bun`; `requirePinnedBun` then runs `bun --revision` → `ENOENT`
when the image lacks `.github/actions/setup-test-bun`'s install. Control: `CI=true` on the control command only (this host's
default `PATH` has no `bun`), `MemoryMax=32G` kept: **RED 1/1 at `16d33a13` and RED 1/1 at `7e596ee0`, same single title `keeps bun late imports …`, first error `[openclaw] CI job unknown: Bun revision verification failed: spawnSync bun ENOENT. Run .github/actions/setup-test-bun before tests.`** (CI printed `CI job core-runtime-infra-system-runtime-hosted-2:` from `GITHUB_JOB`/`OPENCLAW_VITEST_SHARD_NAME`; the control has neither, hence `unknown`). Baseline without `CI`: PASS 3/3 at both SHAs (the node, node-alias
and bun cases pass; `node-short-path` is skipped by the test itself).

### D. `worker-task-pool.memory` — timing race, not environment

The worker allocates a 64 MiB `Buffer`, registers it in a `FinalizationRegistry` whose callback posts
`process.memoryUsage().arrayBuffers`; the test expects that reading to be < warm + 32 MiB. The finalizer runs when V8 has
collected the JS object, but Node's `arrayBuffers` counter drops only when the ArrayBuffer sweeper frees the backing store, so a
late sweep reports the still-allocated 68301847 (= `allocated`), exactly CI's value. Every red here and in CI shows that same
number. Product and test-support blobs identical at all three SHAs.

Baseline (rounds 1–3, CI-like scope): `16d33a13` RED 1/3, `7e596ee0` RED 0/3, `151019db` RED 1/3. Because a 0/3 at upstream
cannot separate "absent upstream" from "not sampled", six more interleaved rounds were run (same scope, same runtime):

| # | label | SHA | file | loadavg before → after | peak memory.current | verdict | failing tests |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `x4-head-wtpm` | 16d33a13 (composite) | `src/infra/worker-task-pool.memory.test.ts` | 3.28 2.68 2.07 → 3.12 2.68 2.08 | 1.20 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 2 | `x4-upstream-wtpm` | 7e596ee0 (upstream) | `src/infra/worker-task-pool.memory.test.ts` | 3.12 2.68 2.08 → 2.88 2.65 2.08 | 1.14 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 1 passed (2)] | collects a completed large external payload while keeping the bounded worker warm |
| 3 | `x4-fork-wtpm` | 151019db (fork) | `src/infra/worker-task-pool.memory.test.ts` | 2.88 2.65 2.08 → 4.30 2.97 2.19 | 1.18 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 4 | `x5-head-wtpm` | 16d33a13 (composite) | `src/infra/worker-task-pool.memory.test.ts` | 4.30 2.97 2.19 → 4.46 3.08 2.24 | 1.04 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 5 | `x5-upstream-wtpm` | 7e596ee0 (upstream) | `src/infra/worker-task-pool.memory.test.ts` | 4.46 3.08 2.24 → 3.84 3.01 2.23 | 1.04 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 6 | `x5-fork-wtpm` | 151019db (fork) | `src/infra/worker-task-pool.memory.test.ts` | 3.84 3.01 2.23 → 3.57 2.99 2.24 | 1.15 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 7 | `x6-head-wtpm` | 16d33a13 (composite) | `src/infra/worker-task-pool.memory.test.ts` | 3.57 2.99 2.24 → 3.36 2.98 2.25 | 1.05 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 8 | `x6-upstream-wtpm` | 7e596ee0 (upstream) | `src/infra/worker-task-pool.memory.test.ts` | 3.36 2.98 2.25 → 3.30 2.98 2.26 | 1.05 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 9 | `x6-fork-wtpm` | 151019db (fork) | `src/infra/worker-task-pool.memory.test.ts` | 3.30 2.98 2.26 → 3.30 3.00 2.28 | 1.19 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 10 | `x7-head-wtpm` | 16d33a13 (composite) | `src/infra/worker-task-pool.memory.test.ts` | 3.30 3.00 2.28 → 3.01 2.95 2.27 | 1.15 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 11 | `x7-upstream-wtpm` | 7e596ee0 (upstream) | `src/infra/worker-task-pool.memory.test.ts` | 3.01 2.95 2.27 → 3.27 3.01 2.31 | 1.17 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 12 | `x7-fork-wtpm` | 151019db (fork) | `src/infra/worker-task-pool.memory.test.ts` | 3.27 3.01 2.31 → 2.95 2.96 2.30 | 1.18 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 13 | `x8-head-wtpm` | 16d33a13 (composite) | `src/infra/worker-task-pool.memory.test.ts` | 2.95 2.96 2.30 → 2.66 2.90 2.29 | 1.05 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 14 | `x8-upstream-wtpm` | 7e596ee0 (upstream) | `src/infra/worker-task-pool.memory.test.ts` | 2.66 2.90 2.29 → 2.36 2.82 2.28 | 1.05 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 15 | `x8-fork-wtpm` | 151019db (fork) | `src/infra/worker-task-pool.memory.test.ts` | 2.36 2.82 2.28 → 2.40 2.81 2.28 | 1.13 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 1 passed (2)] | collects a completed large external payload while keeping the bounded worker warm |
| 16 | `x9-head-wtpm` | 16d33a13 (composite) | `src/infra/worker-task-pool.memory.test.ts` | 2.40 2.81 2.28 → 2.29 2.77 2.28 | 1.15 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 17 | `x9-upstream-wtpm` | 7e596ee0 (upstream) | `src/infra/worker-task-pool.memory.test.ts` | 2.29 2.77 2.28 → 1.99 2.68 2.25 | 1.15 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |
| 18 | `x9-fork-wtpm` | 151019db (fork) | `src/infra/worker-task-pool.memory.test.ts` | 1.99 2.68 2.25 → 1.76 2.60 2.23 | 1.07 GiB | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | — |

| file | SHA | runs | red | verdicts | failing names (count/runs) | CI names reproduced |
| --- | --- | --- | --- | --- | --- | --- |
| `src/infra/worker-task-pool.memory.test.ts` | 16d33a13 (composite) | 6 | 0 | PASS PASS PASS PASS PASS PASS | — | 0/1 (missing: collects a completed large external payload while keeping the bounded worker warm) |
| `src/infra/worker-task-pool.memory.test.ts` | 7e596ee0 (upstream) | 6 | 1 | RED PASS PASS PASS PASS PASS | collects a completed large external payload while keeping the bounded worker warm (1/6) | 1/1 |
| `src/infra/worker-task-pool.memory.test.ts` | 151019db (fork) | 6 | 1 | PASS PASS PASS PASS RED PASS | collects a completed large external payload while keeping the bounded worker warm (1/6) | 1/1 |

**Totals over 9 samples per SHA: `16d33a13` 1/9, `7e596ee0` 1/9 (`x4-upstream-wtpm`), `151019db` 2/9**, every red with the same title
and the identical assertion `expected 68301847 to be less than 34747415` (idle `arrayBuffers` = the allocated value), i.e. CI's
exact failure at the upstream base too. Loadavg at every red was between 1.2 and 2.4 (no load confound); the `heap` case passed
in all 27 runs.

### Environment-control runs

| # | label | SHA | file | loadavg before → after | peak memory.current | verdict | failing tests |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `env-nomemmax-head-usc` — CPUQuota=200% only (no MemoryMax) | 16d33a13 (composite) | `src/infra/update-startup-cached.test.ts` | 1.78 1.59 1.48 → 2.12 1.69 1.52 | 1.54 GiB | PASS [Test Files 1 passed (1); Tests 9 passed (9)] | — |
| 2 | `env-nomemmax-head-usae` — CPUQuota=200% only (no MemoryMax) | 16d33a13 (composite) | `src/infra/update-startup.campaign-apply-error.test.ts` | 2.12 1.69 1.52 → 2.17 1.75 1.55 | 1.63 GiB | PASS [Test Files 1 passed (1); Tests 10 passed (10)] | — |
| 3 | `env-nomemmax-head-uss` — CPUQuota=200% only (no MemoryMax) | 16d33a13 (composite) | `src/infra/update-startup-schedule.test.ts` | 2.17 1.75 1.55 → 2.39 1.84 1.58 | 1.57 GiB | PASS [Test Files 1 passed (1); Tests 3 passed (3)] | — |
| 4 | `env-nomemmax-head-us` — CPUQuota=200% only (no MemoryMax) | 16d33a13 (composite) | `src/infra/update-startup.test.ts` | 2.39 1.84 1.58 → 2.56 1.99 1.65 | 2.14 GiB | PASS [Test Files 1 passed (1); Tests 39 passed (39)] | — |
| 5 | `env-nosetfacl-head-pud` — PATH shim without setfacl/getfacl (MemoryMax=32G kept) | 16d33a13 (composite) | `src/infra/package-update-permission-drift.test.ts` | 2.56 1.99 1.65 → 2.51 2.00 1.66 | 1.13 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 8 passed (9)] | publication permission drift > repairs a recursive named-user POSIX ACL |
| 6 | `env-ci-true-head-urri` — CI=true, no bun on PATH (MemoryMax=32G kept) | 16d33a13 (composite) | `src/infra/update-retained-runtime-imports.process.test.ts` | 2.51 2.00 1.66 → 3.02 2.27 1.78 | 4.46 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 2 passed | 1 skipped (4)] | keeps bun late imports on the old generation through replacement and CLI teardown |
| 7 | `env-nomemmax-upstream-usc` — CPUQuota=200% only (no MemoryMax) | 7e596ee0 (upstream) | `src/infra/update-startup-cached.test.ts` | 3.02 2.27 1.78 → 3.51 2.44 1.85 | 1.61 GiB | PASS [Test Files 1 passed (1); Tests 9 passed (9)] | — |
| 8 | `env-nomemmax-upstream-usae` — CPUQuota=200% only (no MemoryMax) | 7e596ee0 (upstream) | `src/infra/update-startup.campaign-apply-error.test.ts` | 3.51 2.44 1.85 → 3.33 2.53 1.91 | 1.75 GiB | PASS [Test Files 1 passed (1); Tests 10 passed (10)] | — |
| 9 | `env-nomemmax-upstream-uss` — CPUQuota=200% only (no MemoryMax) | 7e596ee0 (upstream) | `src/infra/update-startup-schedule.test.ts` | 3.33 2.53 1.91 → 3.55 2.63 1.95 | 1.56 GiB | PASS [Test Files 1 passed (1); Tests 3 passed (3)] | — |
| 10 | `env-nomemmax-upstream-us` — CPUQuota=200% only (no MemoryMax) | 7e596ee0 (upstream) | `src/infra/update-startup.test.ts` | 3.55 2.63 1.95 → 2.86 2.60 1.99 | 2.15 GiB | PASS [Test Files 1 passed (1); Tests 39 passed (39)] | — |
| 11 | `env-nosetfacl-upstream-pud` — PATH shim without setfacl/getfacl (MemoryMax=32G kept) | 7e596ee0 (upstream) | `src/infra/package-update-permission-drift.test.ts` | 2.86 2.60 1.99 → 2.81 2.60 2.00 | 1.06 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 8 passed (9)] | publication permission drift > repairs a recursive named-user POSIX ACL |
| 12 | `env-ci-true-upstream-urri` — CI=true, no bun on PATH (MemoryMax=32G kept) | 7e596ee0 (upstream) | `src/infra/update-retained-runtime-imports.process.test.ts` | 2.81 2.60 2.00 → 3.28 2.68 2.07 | 4.39 GiB | RED [Test Files 1 failed (1); Tests 1 failed | 2 passed | 1 skipped (4)] | keeps bun late imports on the old generation through replacement and CLI teardown |

## Step 4 — classification

| file | CI rows | class | evidence line |
| --- | --- | --- | --- |
| `src/infra/update-startup-cached.test.ts` | 1 | **CI-ENV** (finite leaf cgroup `memory.max` × 1 GiB `os` fixture mock → `isMemoryPressureHigh()` true → `check()` skipped) | RED 3/3 at `16d33a13` and 3/3 at `7e596ee0` under `MemoryMax=32G` (1/1 CI title); PASS 1/1 at both without `MemoryMax`; DIAG trace in `runs/diag/diag1-head-schedule-memmax.log` |
| `src/infra/update-startup-schedule.test.ts` | 1 | **CI-ENV** (same input) | RED 3/3 + 3/3 (1/1 title), PASS 1/1 + 1/1 without the limit; also RED 3/3 / PASS 1/1 in the probe runs |
| `src/infra/update-startup.campaign-apply-error.test.ts` | 8 | **CI-ENV** (same input) | RED 3/3 + 3/3 with 8/8 CI titles at both SHAs; PASS 10/10 at both without the limit |
| `src/infra/update-startup.test.ts` | 10 | **CI-ENV** (same input) | RED 3/3 + 3/3 with 10/10 CI titles at both SHAs (incl. the 4× 120 s timeouts); PASS 39/39 at both without the limit |
| `src/infra/package-update-permission-drift.test.ts` | 1 | **CI-ENV** (no `setfacl` on the runner image) | PASS 3/3 at both SHAs with `setfacl`; RED 1/1 at both with a `PATH` lacking it, same title and `spawnSync setfacl ENOENT` |
| `src/infra/update-retained-runtime-imports.process.test.ts` | 1 | **CI-ENV** (`CI=true` makes `resolvePinnedBun` return bare `bun`; image has none) | PASS 3/3 at both SHAs; RED 1/1 at both with `CI=true`, same title and `spawnSync bun ENOENT` |
| `src/infra/worker-task-pool.memory.test.ts` | 1 | **UPSTREAM-CARRIED** (flaky: finalizer runs before the ArrayBuffer sweeper frees the 64 MiB store) | red at `7e596ee0` the same way: 1/9 at upstream (`x4-upstream-wtpm`), 1/9 at `16d33a13`, 2/9 at `151019db`, identical assertion `expected 68301847 to be less than 34747415`; product/test blobs identical at all three SHAs; the earlier **CARRIED** label stands corrected to UPSTREAM-CARRIED |

Counts: CI-ENV 6 files (22 CI rows), UPSTREAM-CARRIED 1 file (1 row), COMPOSITE 0, CARRIED 0, BATCH-ONLY 0.
No red in `compact-large-35` is attributable to the composite `16d33a13`.

Note on the earlier `known-classes.tsv` entries: the six CI-ENV labels are re-confirmed, but the mechanism for the four
`update-startup*` files is **not** memory pressure (the earlier "F6 `isMemoryPressureHigh()` under `MemoryHigh=800M`"
reproduction); it is the finite 32 GiB `memory.max` interacting with the fixture's 1 GiB `os.totalmem()` mock. The pods are
not under pressure, and the input is deterministic, which matches the same four files being red in both runs.

## Validation / receipts

- Focused local proof only (`oc-focused`, planner-routed configs, `--maxWorkers=1`), **no Mode-B dispatch, no full suite,
  no Gate 3g fallback** — the workorder forbids dispatch and this lane is evidence-only. `ci: focused-only`.
- Receipts: `lane-evidence/cl35-upstream-controls/runs/{baseline,env,wtpm-extra,diag}/*.meta` (per run: SHA, file, UTC
  start/end, loadavg before/after, scope, peak `memory.current`, exe set, probe JSON, oc-focused receipt + VERDICT line,
  failing titles) and the ANSI-stripped `*.log`; indexes `INDEX.tsv`, `ENVCTL.tsv`, `WTPM-EXTRA.tsv`; generated
  `*-summary.md`. Control dir on ronan: `/home/figs/flesh_beast_best_beast/source/WORKTREES/cl35-ctl.xmFOUF/` (mktemp, left
  in place: `wt-head`, `wt-upstream`, `wt-fork`, `wt-diag`, `runs/`).
- Commands (one control): see `control-scripts/run-control.sh`; sequence drivers `baseline-sequence.sh`, `envctl-sequence.sh`,
  `wtpm-extra-sequence.sh`; summary `summarize.py`.

## Uncertainties and gaps

- All controls ran on ronan (aarch64, 20 CPU, 121 GB) under the pod's `memory.max` and CPU-quota shape, not on x86_64 and not
  inside a Kubernetes pod; the pod's `/proc/self/cgroup` shows `0::/` under a cgroup namespace, so the leaf read there is
  `/sys/fs/cgroup/memory.max` = 32 GiB, the same value the scope exposes here. The mechanism itself was traced in the
  Vitest worker (DIAG lines), so the arch difference does not touch it.
- The `update-startup*` finding does not depend on load; loadavg before each red run ranged 0.5–3.6 (per-run values in the
  tables). The pool-memory flake rate (1–2 of 9 per SHA) is a small-sample estimate; CI (x86_64, one hit in one run) is
  consistent with it but gives no independent rate.
- `worker-task-pool.memory` was re-labelled from CARRIED to UPSTREAM-CARRIED on 1 red in 9 upstream samples; the fork base's
  2/9 and the composite's 1/9 are within the same noise, and none of the drivers' code differs between the three SHAs.
- Nothing here clears any red: the two missing-binary families (`acl`, Bun via `setup-test-bun`) and the finite `memory.max`
  are runner-image / pod facts that the openclaw-bootstrap side owns; the `memory.max × os-mock` interaction is upstream test
  design (#200180 + #206308) and would be an upstream fix, not a lane deliverable.
- `wt-diag` carries two uncommitted diagnostic `console.error` lines (patch in `runs/diag/`); it was never used for a
  counted control and is not part of the lane branch.
- No Mode-B was dispatched (workorder rule); `ci: focused-only`.
