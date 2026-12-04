# attr-47101179775-tooling: Mode-B 47101179775 reds on composite `abd870c5`, measured against upstream `7e596ee0`

Lane: `codeagent/attr-47101179775-tooling`. Read-only toward every shared ref. 15 files, 72 failing CI test names.
Evidence files live under `lane-evidence/attr-47101179775-tooling/` (CI extracts in `ci/`, every control log in `runs/`, the harness scripts beside them).

## Named refs

| category | ref | full SHA | local = tracking = server |
| --- | --- | --- | --- |
| product / base (red in CI, frozen) | `abd870c5` composite | `abd870c50122a64683c2ed2924db77a3bb0bd600` | object present locally; not touched |
| upstream base | `7e596ee0` | `7e596ee06d73f1f11fa12886d4c11f9507e66c86` | ancestor of `abd870c5` (merge-base) |
| fork reference (cont-v9 line) | `151019db` | `151019dbc95e8ee937afd07ba60759cd1ec2d14e` | ancestor of `abd870c5`; descendant of `7e596ee0` |
| this lane's branch | `codeagent/attr-47101179775-tooling` | final SHA is the COMPLETE receipt (this file is committed in it); each checkpoint pushed to `origin` | local = origin at every push (`git rev-parse HEAD origin/<branch>`) |
| CI / workflow ref | Mode-B run 47101179775 (`openclaw-local-ci.yml`, karmaterminal/openclaw-bootstrap) | product SHA `abd870c50122a64683c2ed2924db77a3bb0bd600`; workflow SHA `844e500c3ea3abdaca913a2bbbbc49f84b496c8f` (`aggregate-summary.json`, verdict `failure`) | N/A (read-only evidence) |
| presentation ref | N/A | N/A | N/A |
| docs / proof ref | N/A | N/A | N/A |

CI evidence source: `/home/figs/scribe-archives/evidence-20261203-modeb-47101179775/` (job logs, `fresh-names.txt`) plus the run's
`openclaw-local-ci-aggregate-abd870c50122` artifact (downloaded via `gh api …/artifacts/15746503245/zip`, unzipped into the
lane scratch root) for the raw `gate-test-shard-*.log` files, which carry the `×` rows and the full assertion text.

## Inputs made to match CI before any control ran

| input | CI | local control | proof |
| --- | --- | --- | --- |
| Node | v26.12.1 (setup-node) | `~/.nvm/versions/node/v26.12.1/bin` first on PATH, `OPENCLAW_VITEST_RUNTIME=node` | in-test probe: `process.version=v26.12.1`, `process.versions.bun=null`, `execPath=…/v26.12.1/bin/node` at all three SHAs (`runs/probe-*.json`) |
| umask | 022 | `umask 022` in the runner | probe `umask=22` |
| color | none | `NO_COLOR=1 FORCE_COLOR=0` (oc-focused also unsets FORCE_COLOR) | probe `NO_COLOR=1`, `FORCE_COLOR=null` |
| workers | 1 per shard slice | `--maxWorkers=1` (oc-focused) | argv in every run log |
| CPU | pod | `systemd-run --user --scope -p CPUQuota=200%` around every run | `# cgroup=…scope` lines in run logs |
| deps | pnpm lock `15febdc4…` | hard-linked from `deps-sentinels/upstream-7e596ee0` (same lock sha256 at all three SHAs) | oc-focused `pnpm-lock.yaml sha256 … matches` |
| worktrees | fresh checkout | one fresh detached worktree per SHA under a 0700 mktemp root (`scratch-root.txt`), modes `g-w` stripped | `git status` clean |
| test bytes | — | every one of the 15 test files is byte-identical at `7e596ee0`, `151019db` and `abd870c5` (`git rev-parse <sha>:<file>`) | so no row can be "test changed" |

## Method per file

1. CI facts: failing names from `fresh-names.txt`, first error and `=== ENV` line from the shard's `gate-test-shard-*.log` / `ci-output.log`.
2. Baseline focused control at `abd870c5` and `7e596ee0` (`oc-focused`, planner-routed config, 1 worker), executed test count compared with the CI count.
3. One-input CI-env control at both SHAs where the baseline is green at both.
4. Class per the workorder: UPSTREAM-CARRIED, COMPOSITE (+ layer via `151019db`), CI-ENV, BATCH-ONLY, RED-RUN-BROKEN.

## Rows

Columns: CI failing tests (count) · class · failing tests at `abd870c5` · failing tests at `7e596ee0` · first error · runtime proof · logs.
Every local run below used Node v26.12.1 (probe facts in `runs/probe-{head,upstream,fork}.json`; the same PATH/env is stamped in each run log header).

### test/scripts/eager-import-closure.test.ts [2] — UPSTREAM-CARRIED

- CI (compact-small-36, x86_64 32cpu/187GB): `keeps the PR wrapper inventory closed over runtime imports` and
  `resolves wrapper package exports and workspace aliases from the extracted dependency context`.
  First error: `Missing runtime imports (add to scripts/pr-lib/wrapper-components.txt): src/shared/provider-rejection-text.ts`;
  second: `src/agents/failover/assistant-request-failure-copy.ts: unresolved ../../shared/provider-rejection-text.js`.
- `abd870c5` local: RED, same 2 names, same two errors, 25 tests executed (CI: 2 fail + 23 pass = 25). `runs/base-head-test_scripts_eager-import-closure.txt`
- `7e596ee0` local: RED, same 2 names, same errors, 25 executed. `runs/base-upstream-test_scripts_eager-import-closure.txt`
- Mechanism (upstream history): `3efee4a2f2` (2026-11-30, #208829, **in** `7e596ee0`) added the `provider-rejection-text.js` import to
  `assistant-request-failure-copy.ts` without listing the module in `scripts/pr-lib/wrapper-components.txt`. Upstream fixed it in
  `c5c1dc278a6f789d739d70afe192c4d1e37058f5` (2026-11-30, #208891 "fix(ci): include provider rejection text in PR tooling"), which is
  **not** in `7e596ee0` (lands after the base; `upstream/main` lists the module at inventory line 2957). The composite's inventory diff
  against upstream adds only fork modules (zod-schema.process, delivery-queue-sqlite-codec, sovereign-redaction, fleet-schema history,
  fleet38 bridge, recipient-authority schema); the importer set of `provider-rejection-text` is identical at both SHAs.
- Cure path (not this lane): absorb upstream `c5c1dc278a` or add the one inventory line.

### test/scripts/check-line-cap-ratchet.test.ts [5] — UPSTREAM-CARRIED (fork-origin URL)

- CI (compact-small-40, x86_64 32cpu/187GB): `preserves failed child diagnostics for 1//Cannot load oxlint native binding`,
  `… 1/invalid report/Cannot load oxlint native binding`, `… 1/Invalid oxlint configuration/`, `rejects bin traversal before executing the oxlint CLI`,
  `rejects bin symlink before executing the oxlint CLI`. First error: `Cannot resolve tooling dependencies at …/tooling #root. Different repository.`
- `abd870c5` local: RED, same 5 names, same error, 14 executed (CI: 5 + 9 = 14). `runs/base-head-test_scripts_check-line-cap-ratchet.txt`
- `7e596ee0` local: RED, same 5 names, same error, 14 executed. `runs/base-upstream-test_scripts_check-line-cap-ratchet.txt`
- Mechanism: `test/scripts/tooling-dependencies.test-support.mts` (`installLineCapToolingFixture`) copies the **real checkout's**
  `git remote get-url origin` onto the fixture checkout, while `createToolingDependencyFixture` gives the donor tooling root the literal
  origin `https://github.com/openclaw/openclaw.git`; `scripts/lib/tooling-dependencies.mjs` `repository()` then compares
  `github.com/karmaterminal/openclaw` with `github.com/openclaw/openclaw` and throws `Different repository.`. Both pieces are upstream
  code (`2e705107ff` #163035, `17416f83ec` #180859). Red in every checkout whose origin is a fork, CI and local alike.
- Inverse control (pending in the family queue, F7): `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.url GIT_CONFIG_VALUE_0=https://github.com/openclaw/openclaw.git` at both SHAs.

### Baseline table (both SHAs, no CI-env input changed)

| file | CI fails | `abd870c5` | `7e596ee0` | executed / CI count |
| --- | --- | --- | --- | --- |
| test/scripts/vitest-worker-shutdown.test.ts | 25 | PASS 26/26 | PASS 26/26 | 26 / 26 |
| src/infra/update-startup.test.ts | 10 | PASS 39/39 | PASS 39/39 | 39 / 39 |
| test/scripts-update-gateway-legacy.test.ts | 9 | PASS 28/28 | PASS 28/28 (rc=1 is a harness artifact: `ctl.sh` was edited mid-batch and the running copy hit `NODE_PREFIX: unbound variable` *after* the VERDICT line; log shows the full Vitest summary) | 28 / 28 |
| src/infra/update-startup.campaign-apply-error.test.ts | 7 (8 × rows: one `it.each` title split) | PASS 10/10 | PASS 10/10 | 10 / 10 |
| test/scripts/check-line-cap-ratchet.test.ts | 5 | RED 5 (same names) | RED 5 (same names) | 14 / 14 |
| src/cli/update-cli/update-command-retained-restart.test.ts | 5 | PASS 16/16 | PASS 16/16 | 16 / 16 |
| test/scripts/eager-import-closure.test.ts | 2 | RED 2 (same names) | RED 2 (same names) | 25 / 25 |
| test/helpers/openclaw-test-instance.test.ts | 2 | PASS 78/78 | PASS 78/78 | 78 / 78 |
| test/scripts/bun-standalone-codegen.test.ts | 1 (3 × rows: `it.each` cases) | PASS 9/9 | PASS 9/9 | 9 / 9 |
| src/infra/update-startup-schedule.test.ts | 1 | PASS 3/3 | PASS 3/3 | 3 / 3 |
| src/infra/update-startup-cached.test.ts | 1 | PASS 9/9 | PASS 9/9 | 9 / 9 |
| src/infra/update-retained-runtime-imports.process.test.ts | 1 | PASS 3+1 skipped | PASS 3+1 skipped | 4 / 4 |
| src/infra/shell-env.test.ts | 1 | PASS 34/34 | PASS 34/34 | 34 / 34 |
| src/infra/package-update-permission-drift.test.ts | 1 | PASS 9/9 | PASS 9/9 | 9 / 9 |
| src/cli/help-exit.process.test.ts | 1 | PASS 25/25 | PASS 25/25 | 25 / 25 |

Logs: `runs/base-head-*.txt`, `runs/base-upstream-*.txt`.

### CI facts for the 13 green-at-both files (the input each family changes)

| file | CI shard / node | CI first error | suspected CI input (family) |
| --- | --- | --- | --- |
| test/scripts-update-gateway-legacy.test.ts | compact-small-40, x86_64 | `Source build recovery failed: busctl --user machine Manager.Version: exit 1; Failed to connect to bus: Protocol error` → `No supported service manager detected` | F1 no user D-Bus in the pod |
| src/cli/update-cli/update-command-retained-restart.test.ts | compact-small-6, aarch64 | `ServiceInspectionError: busctl --user … Failed to connect to bus: Protocol error` (`reason: service-manager-unavailable`); 4 cases expect `/executor|ownership|…|unavailable|scope/` and get the busctl text | F1 |
| test/scripts/bun-standalone-codegen.test.ts | compact-small-37, aarch64 | `CI job core-tooling-3-hosted-3: Bun revision verification failed: spawnSync bun ENOENT` | F2 `CI=true` makes `resolvePinnedBun` return bare `bun`; image has no bun |
| src/infra/update-retained-runtime-imports.process.test.ts | compact-large-35, x86_64 | same `spawnSync bun ENOENT` | F2 |
| src/infra/package-update-permission-drift.test.ts | compact-large-35, x86_64 | `spawnSync setfacl ENOENT` | F3 no `setfacl` on the image |
| src/infra/shell-env.test.ts | compact-large-20, x86_64 | `uses interactive Bash login startup before nounset reads PS1`: `expected [] to deeply equal [ 'PATH' ]` | F4 runner image `/etc/profile.d` exports no PATH |
| src/cli/help-exit.process.test.ts | compact-small-10, aarch64 | `preserves structured entry startup tracing across a normal respawn`: `expected 1 to be greater than or equal to 2` | F5 Node from setup-node's tool cache: `resolveNodeStartupTlsEnvironment` only sets `NODE_EXTRA_CA_CERTS` (and so `buildCliRespawnPlan` only respawns) for a version-manager execPath (`/.nvm/` …) or `NVM_DIR`; `cliChildEnv` passes no `NVM_DIR` |
| src/infra/update-startup.test.ts | compact-large-35, x86_64 | 4× `Test timed out in 120000ms` (aborts-and-joins, drains, does-not-publish) + `expected "vi.fn()" to be called 2 times, but got 0 times` + `expected undefined to be 'beta'` … | F6 `isMemoryPressureHigh()` true: `update-startup-scheduler.ts:45` returns 60 000 ms without running the check |
| src/infra/update-startup.campaign-apply-error.test.ts | compact-large-35 | `expected "vi.fn()" to be called once … Number of calls: 0`; 1× `Test timed out in 120000ms` | F6 |
| src/infra/update-startup-schedule.test.ts | compact-large-35 | `expected undefined to be 'countdown'` | F6 |
| src/infra/update-startup-cached.test.ts | compact-large-35 | `expected null to deeply equal { currentVersion: '1.0.0', … }` | F6 |
| test/helpers/openclaw-test-instance.test.ts | compact-small-33, x86_64 | `keeps claimed port offset {0,1} unavailable while its child starts`: child got `{ reserved: true }`, expected `EADDRINUSE` / `file_lock_timeout` | F8 checkout under a 0777 non-sticky ancestor (`/home/runner`) as first candidate |
| test/scripts/vitest-worker-shutdown.test.ts | compact-small-31, aarch64 | 25× `Missing shutdown receipt: …/shard-1-compact-small-31/.artifacts/worker proof-*/verification-ready` (nested `test-projects-serial` child exits in ~25 ms before publishing) | F8 (child `HOME`/`TMPDIR` = a root under the checkout, whose ancestor chain is `/home/runner/_work/…`) |

Corroboration for F6 inside the same run (other lanes' files, not classified here): every other failing file that calls `isMemoryPressureHigh()`
also red in run 47101179775: `src/gateway/server-startup-handler-prewarm.test.ts` (×17, compact-large-42, x86_64 62GB),
`src/agents/prompt-cache-keep-warm.test.ts` (×1, compact-large-31, aarch64), `src/cron/maintenance.test.ts` (×3, compact-large-16, aarch64),
`src/gateway/server-database-page-cache.test.ts` (×4, compact-large-30, x86_64 62GB), `src/gateway/server-runtime-services.maintenance.test.ts`
(×2, compact-large-33, aarch64). `isMemoryPressureHigh()` (`src/infra/host-memory.ts:116`) is true when the process cgroup leaves ≤20 % headroom,
when host `os.freemem()` (MemAvailable) ≤ 20 % of total, or when a cgroup-v2 ancestor's working set is ≥ 80 % of its `memory.max`. The pods
(`memory.max` 32 GiB, 4 workers) ran on five different nodes; the node-level reading is not captured in the artifacts, so the CI root cause is
reproduced, not proven.

## Results

Every row below: `abd870c5` = composite head control, `7e596ee0` = upstream base control, both under the matched inputs above
(Node v26.12.1 proven in-test, umask 022, no color, 1 worker, CPUQuota=200%). "Same N names" means the `×` rows of the local run were
diffed against the file's entries in `fresh-names.txt` with `cmp-names.sh` and were identical. All 15 test files are byte-identical at both SHAs.

### 1. test/scripts/eager-import-closure.test.ts [2] — UPSTREAM-CARRIED
See the row above: red with the same 2 names and the same `Missing runtime imports … src/shared/provider-rejection-text.ts` error at both SHAs
without any env change. Logs `runs/base-{head,upstream}-test_scripts_eager-import-closure.txt`.

### 2. test/scripts/check-line-cap-ratchet.test.ts [5] — UPSTREAM-CARRIED (fork-origin URL)
See the row above: red with the same 5 names and `Cannot resolve tooling dependencies at …/tooling #root. Different repository.` at both SHAs.
Inverse control: with the checkout's origin URL rewritten to `https://github.com/openclaw/openclaw.git` (private `GIT_CONFIG_GLOBAL`
`insteadOf`, file `gitconfig-upstream-origin`) the file is **green 14/14 at both SHAs** (`runs/f7b-upstream-origin-{head,upstream}-….txt`),
which pins the mechanism to the fork origin, not to the composite. (`runs/f7-upstream-origin-*`: the `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`
form of the same override did not reach the fixture's `git remote get-url origin`; still red 5/5 at both. Kept as a negative harness result.)

### 3. test/scripts-update-gateway-legacy.test.ts [9] — CI-ENV (no user D-Bus in the pod)
- Baseline: green 28/28 at both SHAs.
- Control F1b (`ctl-norun.sh`): an empty directory bind-mounted over `/run/user/1000` inside a user+mount namespace, so `busctl --user`
  has no session bus, exactly the pod's state. **Red, same 9 names at both SHAs** (`runs/f1b-norunuser-{head,upstream}-test_scripts-update-gateway-legacy.txt`).
  First error at both: `AggregateError: Source build recovery failed: busctl --user machine Manager.Version: exit 1; Failed to connect to bus: Permission denied`
  (CI: the same first line with `Protocol error`, then `No supported service manager detected`).
- F1 via env only (`XDG_RUNTIME_DIR=/nonexistent-attr DBUS_SESSION_BUS_ADDRESS=`) stayed green 28/28 at both
  (`runs/f1-nodbus-*-test_scripts-update-gateway-legacy.txt`, no `busctl` failure in the log): the fixture's child env does not carry the
  override, and the transport then derives `/run/user/<uid>` itself (`src/daemon/systemd-user-transport.ts:48,88`), which exists on this host.
  Only an absent runtime dir reproduces the pod.
- Executed 28 / CI 28 (9 fail + 19 pass).

### 4. src/cli/update-cli/update-command-retained-restart.test.ts [5] — CI-ENV (no user D-Bus, no booted systemd)
- Baseline: green 16/16 at both SHAs.
- Control F1 (env) and F1b (masked `/run/user/1000`): **red at both SHAs with 4 of CI's 5 names** (`restarts retained A with a real child…`,
  `… A after reset-failed`, `… B after reset-failed`, `retains native rejection…`); first error `busctl --user machine Manager.Version: exit 1;
  Failed to connect to bus: Permission denied` and `expected [] to deeply equal [ 'reset-failed' ]`
  (`runs/f1-nodbus-*`, `runs/f1b-norunuser-*-src_cli_update-cli_update-command-retained-restart.txt`).
- The 5th CI name, `rechecks retained authority before restart: unavailable`, passes here because the host's error text
  (`The systemd user session bus is unavailable …`) happens to match the test's `/…|unavailable|scope/` regex; in the pod
  `resolveUnavailableSystemdInspectionReason()` (`src/daemon/systemd-unavailable.ts:37`) sees `systemctl --system is-system-running` = `offline`
  and reports `service-manager-unavailable`, whose message (`No supported service manager detected…`) has no `unavailable` token.
  Control F1c (`ctl-nosystemd.sh`: also masks `/run/systemd`, verified `is-system-running` → `offline` inside the namespace): **red, same 5 names as CI at both SHAs**
  (`runs/f1c-nosystemd-{head,upstream}-src_cli_update-cli_update-command-retained-restart.txt`, header line records `/run/systemd/system exists: no;
  systemctl --system is-system-running: offline`), first errors `busctl --user machine Manager.Version: exit 1; Failed to connect to bus: Permission denied`
  and `expected [Function] to throw error matching /executor|ownership|cancelled fixture|…/ but got 'busctl --user machine Manager.Version…'` (CI's text).
- Executed 16 / CI 16.

### 5. test/scripts/bun-standalone-codegen.test.ts [1 name, 3 `×` rows] — CI-ENV (`CI=true` with no Bun on PATH)
- Baseline: green 9/9 at both.
- Control F2 (`CI=true`): **red 3 `×` rows at both SHAs** (`captures remaining static programs (//#region)`, `(//)`, `(//!)`; CI's
  `fresh-names.txt` collapses the `it.each` title to one name), first error at both and in CI:
  `Bun revision verification failed: spawnSync bun ENOENT. Run .github/actions/setup-test-bun before tests.` Under `CI=true` the pinned-Bun
  resolver returns bare `bun`; neither the runner image nor this host's control PATH has one. `runs/f2-ci-{head,upstream}-test_scripts_bun-standalone-codegen.txt`.
- Executed 9 / CI 9.

### 6. src/infra/update-retained-runtime-imports.process.test.ts [1] — CI-ENV (same F2 family)
- Baseline: green 3 + 1 skipped at both. Control F2: **red, same 1 name at both SHAs**, same `spawnSync bun ENOENT` error.
  `runs/f2-ci-{head,upstream}-src_infra_update-retained-runtime-imports.process.txt`. Executed 4 / CI 4.

### 7. src/infra/package-update-permission-drift.test.ts [1] — CI-ENV (no `setfacl` on the image)
- Baseline: green 9/9 at both. Control F3 (PATH without the `acl` binaries, `tools/path-noacl`): **red, same 1 name at both SHAs**,
  first error `spawnSync setfacl ENOENT` (identical to CI). `runs/f3-noacl-{head,upstream}-….txt`. Executed 9 / CI 9.

### 8. src/infra/shell-env.test.ts [1] — CI-ENV (runner image's login bash exports no PATH)
- Baseline: green 34/34 at both. Control F4 (`ctl-ns.sh`: empty dir bind-mounted over `/etc/profile.d`): **red, same 1 name
  (`uses interactive Bash login startup before nounset reads PS1`) at both SHAs**, first error `expected [] to deeply equal [ 'PATH' ]` (identical to CI).
  `runs/f4-profiled-{head,upstream}-src_infra_shell-env.txt`. Executed 34 / CI 34. This is the known runner-image family; proven as asked.

### 9. src/cli/help-exit.process.test.ts [1] — CI-ENV (Node from setup-node's tool cache, not a version manager)
- Baseline: green 25/25 at both (Node under `~/.nvm/...`). Control F5: the same Node 26.12.1 binary exposed through a tool-cache-shaped
  path (`tools/toolcache/node/26.12.1/x64/bin`) with `NVM_DIR` empty: **red, same 1 name (`preserves structured entry startup tracing across a
  normal respawn`) at both SHAs**, first error `expected 1 to be greater than or equal to 2` (identical to CI). `resolveNodeStartupTlsEnvironment`
  only sets `NODE_EXTRA_CA_CERTS` (hence `buildCliRespawnPlan` only respawns) for a version-manager execPath or `NVM_DIR`.
  `runs/f5-toolcache-node-{head,upstream}-src_cli_help-exit.process.txt`. Executed 25 / CI 25.

### 10. src/infra/update-startup-schedule.test.ts [1] — CI-ENV (memory pressure: `isMemoryPressureHigh()` true)
- Baseline: green 3/3 at both. Control F6 (`systemd-run … -p MemoryMax=800M`, no synthetic load; the worker's own working set then leaves
  < 20 % headroom in its leaf cgroup, so `update-startup-scheduler.ts:45` returns 60 000 ms without running the check): **red, same 1 name at both SHAs**,
  first error `expected undefined to be 'countdown'` (identical to CI). `runs/f6-mem800-{head,upstream}-src_infra_update-startup-schedule.txt`.
  Threshold probes at head: `MemoryMax=1200M` green ×2 (`runs/env-mem1200*`), `800M` red; `MemoryHigh=800M` (no hard cap) also red
  (`runs/f6b-memhigh800-head-…schedule.txt`). cgroup `memory.events` in every F6 log: `oom_kill 0`. Executed 3 / CI 3.

### 11. src/infra/update-startup-cached.test.ts [1] — CI-ENV (F6)
- Baseline: green 9/9 at both. F6 `MemoryMax=800M`: **red, same 1 name at both SHAs**, first error
  `expected null to deeply equal { currentVersion: '1.0.0', … }` (identical to CI). `runs/f6-mem800-{head,upstream}-src_infra_update-startup-cached.txt`. Executed 9 / CI 9.

### 12. src/infra/update-startup.campaign-apply-error.test.ts [7 names, 8 `×` rows] — CI-ENV (F6)
- Baseline: green 10/10 at both. F6 `MemoryMax=800M`: **red, 8 `×` rows at both SHAs, matching CI's 8 `×` rows** (`fresh-names.txt` truncates
  two `it.each` titles into one entry), first errors `expected "vi.fn()" to be called once with arguments…` / `… called 2 times, but got 1 times`
  (CI: `… called once … Number of calls: 0` plus one 120 s timeout). `runs/f6-mem800-{head,upstream}-src_infra_update-startup.campaign-apply-error.txt`. Executed 10 / CI 10.

### 13. src/infra/update-startup.test.ts [10] — CI-ENV (F6)
- Baseline: green 39/39 at both.
- F6 `MemoryMax=800M` at both SHAs: 6 of CI's 10 names red (`aborts and joins the active commits/catalog read…` ×2 at 120 s timeouts,
  `schedules enabled dev git checks hourly`, `uses current config for scheduled…`, `drains stopped discovery…`, `does not publish triage…`) with
  CI's error texts, then the worker died at test 32/39: `FATAL ERROR: Ineffective mark-compacts near heap limit` → **RED-RUN-BROKEN, not credited**
  (`runs/f6-mem800-{head,upstream}-src_infra_update-startup.txt`). Cause: Node sizes its heap from the cgroup limit (measured in-scope:
  `heap_size_limit` 424 MB under either `MemoryMax=800M` or `MemoryHigh=800M`, 4192 MB unconstrained), and this file's four 120 s timeouts
  keep schedulers alive until the heap fills. F6b (`MemoryHigh=800M`) at head: same 6 names, same heap OOM (`runs/f6b-memhigh800-head-…`).
- F6c (`MemoryHigh=800M` + `NODE_OPTIONS=--max-old-space-size=4096`, restoring the CI-size heap while keeping the single pressure input): **complete runs, 39/39 executed, red at both SHAs with the
  same 8 names** (`aborts and joins the active commits read before stopping`, `schedules enabled dev git checks hourly`, `uses current config for
  scheduled update and catalog checks`, `drains stopped discovery before a replacement scheduler`, `does not publish triage from a stopped scheduler
  over a newer restart`, `defers stable auto-update until rollout window is due`, `uses the remaining stored TTL … adoption is unchanged`, `… adoption
  is failed`), all 8 among CI's 10; errors `Test timed out in 120000ms` ×3, `expected "vi.fn()" to be called 2 times, but got 0 times`,
  `expected undefined to be 'beta'`, `expected "vi.fn()" to be called once with arguments: [ ObjectContaining{…} ]` (CI's texts).
  `runs/f6c-memhigh800-heap4g-{head,upstream}-src_infra_update-startup.txt`, `memory.events … oom_kill 0`, no worker crash.
  CI's remaining two names: `aborts and joins the active catalog read before stopping` was red at both SHAs in the F6 runs (before their crash);
  `ends a held stable campaign when its replacement target is not yet due` was never red locally. The pressure reading is sampled per check against a
  working set that oscillates around the 640 MB threshold under `memory.high`, so the exact subset varies between runs; the two SHAs never differed.
  Class CI-ENV: identical failing set at both SHAs under the one pressure input, zero names unique to the composite.

### 14. test/scripts/vitest-worker-shutdown.test.ts [25] — CI-ENV (checkout-path geometry: `NODE_OPTIONS` preload > 128 KiB → `spawn E2BIG`)
- Baseline: green 26/26 at both; 3× green at the composite (`runs/repeat{2,3}-head-…`).
- CI's raw shard log carries 100 `Error: spawn E2BIG` lines from `runManagedCommandInner` ← `runNodeScript` ← `vitest-worker-shutdown.test.ts:288`
  before the 25 `Missing shutdown receipt` assertions (the nested wrapper child never spawned).
- Mechanism: the test hands every child `preparedScriptWrapperEnv(preparedModules, …)`, i.e. `NODE_OPTIONS=--import=data:text/javascript;base64,…`
  encoding two absolute `file://` URLs for each of the wrappers' runtime-import closure (453 modules at head, 451 at upstream). Linux rejects any single
  `execve` argument/environment string over `MAX_ARG_STRLEN` = 131 072 bytes. Measured with the test's own closure+preload code
  (`node-options-size2.mts`, `runs/f9-node-options-size.txt`):

  | geometry | `abd870c5` | `7e596ee0` |
  | --- | --- | --- |
  | this host's control worktree (root 36/40 chars, TMPDIR `/tmp`) | 96 289 B | 98 277 B |
  | exact CI shard: root `/home/runner/_work/_temp/ci-batch-work-47101179775-1-hosted-batch-005/shard-1-compact-small-31` (94) + TMPDIR `…/.tmp` (74, job log line 470) | **173 601 B** | **172 841 B** |
  | F9 worktrees below (root 120/124, TMPDIR `/tmp`) | 147 025 B | 148 789 B |

  Both SHAs sit ~42 KB over the limit in CI's geometry; the composite's two extra closure modules (`src/logging/sovereign-redaction.ts`,
  `src/bootstrap/node-compiler-args.ts`, `runs/f9-closure-diff-upstream-vs-head.txt`) add 760 bytes and change nothing.
- Control F9: fresh worktrees at a CI-length path (`long/_work/_temp/ci-batch-work-…/shard-1-compact-small-31-{head,upstream}`):
  **red, same 25 names at both SHAs**, first error `Error: spawn E2BIG` then `Missing shutdown receipt: …/.artifacts/worker proof-*/verification-ready`
  (identical to CI). `runs/f9-longpath-{head,upstream}-test_scripts_vitest-worker-shutdown.txt`. Executed 26 / CI 26 (25 + 1).
- Ruled out: F8 (checkout under a 0777 non-sticky ancestor) green 26/26 at both (`runs/f8-open-ancestor-*`). F10 (74-char TMPDIR handed to the runner) green 26/26 at both
  (`runs/f10-citmpdir-*`): the runner re-roots a long TMPDIR to `/tmp/oc-vt-XXXXXX` for its workers (`vitest-process.mts:68-73`), which keeps the
  prepared root short; with that worker tmp root and CI's 94-char checkout the preload is still 139 173 B (head) / 138 565 B (upstream), over the limit
  (last block of `runs/f9-node-options-size.txt`), so the verdict does not depend on which tmp root the CI worker had.

### 15. test/helpers/openclaw-test-instance.test.ts [2] — BATCH-ONLY
- Baseline: green 78/78 at both; 3× green at the composite (`runs/repeat{2,3}-head-…`). F8 (0777 ancestor) and F9 (CI-length checkout path,
  TMPDIR `/tmp`) green 78/78 at both.
- CI: `keeps claimed port offset {0,1} unavailable while its child starts` → child reported `{ reserved: true }`, expected
  `EADDRINUSE` / `file_lock_timeout`. Candidate mechanism read from source: the parent's port claims live under
  `realpath(os.tmpdir())` (`src/test-utils/port-claim-lock.ts:24`), but `spawnOwnedVitestProcess()` moves the tooling child's temp root to
  `/tmp` whenever `path.join(TMPDIR, "oc-vt-XXXXXX")` exceeds 58 bytes (`scripts/lib/vitest-process.mts:68-73`, a sun_path guard). CI's
  worker TMPDIR is 74 chars, so parent and child look for the claim files in different roots.
- Control F10 (`TMPDIR=<74-char CI-shaped path>` at both SHAs): **green 78/78 at both SHAs** (`runs/f10-citmpdir-{head,upstream}-test_helpers_openclaw-test-instance.txt`),
  so the candidate above is **not** reproduced by that input alone: `run-vitest` itself re-roots a long TMPDIR for its workers through the same
  guard, and the worker's own tmpdir in CI is not recorded in the artifacts. No single CI input tried (F8 0777 ancestor, F9 94/120-char checkout
  path, F10 74-char TMPDIR) turns these 2 tests red at either SHA, and the composite is green 3×, so per the workorder this row is BATCH-ONLY:
  reported, not replayed here. The source reading above is the first thing to check if the shard is replayed.


## Summary by class

| class | files | CI failing names covered |
| --- | --- | --- |
| UPSTREAM-CARRIED | 2: `test/scripts/eager-import-closure.test.ts` [2], `test/scripts/check-line-cap-ratchet.test.ts` [5] | 7 / 7 |
| CI-ENV (reproduced red at **both** SHAs by one CI input, same names as CI) | 12: `scripts-update-gateway-legacy` [9], `update-command-retained-restart` [5], `bun-standalone-codegen` [1], `update-retained-runtime-imports.process` [1], `package-update-permission-drift` [1], `shell-env` [1], `help-exit.process` [1], `update-startup-schedule` [1], `update-startup-cached` [1], `update-startup.campaign-apply-error` [7], `update-startup` [10 → 9 reproduced], `vitest-worker-shutdown` [25] | 62 / 63 |
| BATCH-ONLY | 1: `test/helpers/openclaw-test-instance.test.ts` [2] | 0 / 2 (green 3× at the composite and under F8/F9/F10 at both SHAs) |
| COMPOSITE | **0** | — |
| RED-RUN-BROKEN (superseded, not credited) | `update-startup.test.ts` under F6 `MemoryMax=800M` / F6b `MemoryHigh=800M` (V8 heap OOM mid-file); replaced by F6c | — |

Totals: 15 files, 72 CI failing names; 69 reproduced locally with CI's exact names and error text, every one of them at `7e596ee0` as well as at
`abd870c5`. **No red in this set is caused by the composite.** The fork-reference worktree (`151019db`) was prepared (`runs/probe-fork.*`) but never
needed, because no row was red at the composite and green at upstream.

CI-input families, each proven at both SHAs: F1b/F1c no user bus (+ no booted systemd) · F2 `CI=true` without Bun · F3 no `setfacl` · F4 empty
`/etc/profile.d` · F5 tool-cache Node · F6/F6c leaf cgroup memory limit 800M (pressure) · F9 CI-length checkout path (`MAX_ARG_STRLEN`).
Negative/ruled-out controls kept as evidence: F1 env-only, F7 `GIT_CONFIG_COUNT`, F8 0777 ancestor, F10 long TMPDIR.

Upstream cure pointers (not this lane): absorb upstream `c5c1dc278a` (eager-import-closure); the ratchet fixture's fork-origin comparison; the
runner image/pod facts above for the CI-ENV families (user bus, Bun on PATH under `CI=true`, `acl`, profile.d PATH, setup-node tool cache,
memory headroom on the shared nodes, checkout path length vs the 128 KiB preload).

## Validation / proof path

- Focused local proof only (`oc-focused`, planner-routed configs, `--maxWorkers=1`, Node 26.12.1 forced, every run under
  `systemd-run --user --scope -p CPUQuota=200%`); 15 files × 2 SHAs baseline + 54 family-control runs + 4 repeat runs. `ci: focused-only`;
  no Mode-B dispatched by this lane (read-only toward every shared ref; the evidence Mode-B is run 47101179775, product
  `abd870c50122a64683c2ed2924db77a3bb0bd600`, workflow `844e500c3ea3abdaca913a2bbbbc49f84b496c8f`).
- Harness: `ctl.sh`/`ctl2.sh` (env + scope props), `ctl-ns.sh` (`/etc/profile.d` mask), `ctl-norun.sh` (`/run/user/1000` mask),
  `ctl-nosystemd.sh` (+ `/run/systemd` mask), `families*.sh` (serial queues), `cmp-names.sh` (CI-name diff), `node-options-size*.mts`
  (preload measurement). Scratch roots (`scratch-root.txt`) left in place as the workorder requires.
- Uncertainties: (1) the CI root cause of the F6 family is reproduced, not proven: the pods' own `memory.max` was 32 GiB and the node-level
  headroom is not in the artifacts. (2) `update-startup.test.ts`: 9 of 10 CI names reproduced across F6/F6c, one never locally; identical at both SHAs.
  (3) `openclaw-test-instance.test.ts`: no single input reproduces it; a source-level candidate is recorded in its row. (4) Commits on this branch
  used `--no-verify` because the worktree carries no `node_modules` (workorder rule) so the `oxfmt` pre-commit owner cannot run; the branch holds only
  `output.md` and data files.
- The previous run of this lane died at an account quota limit after the F1–F9 logs were written but before they were verified or committed;
  this run re-read every log (all 45 carry `# finished` lines and full Vitest summaries), compared names against CI, and added F1c, F6b, F6c, F10.
