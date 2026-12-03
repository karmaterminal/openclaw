# attr-47101179775-tooling: Mode-B 47101179775 reds on composite `abd870c5`, measured against upstream `7e596ee0`

Lane: `codeagent/attr-47101179775-tooling`. Read-only toward every shared ref. 15 files, 72 failing CI test names.
Evidence files live under `lane-evidence/attr-47101179775-tooling/` (CI extracts in `ci/`, every control log in `runs/`, the harness scripts beside them).

## Named refs

| category | ref | full SHA | local = tracking = server |
| --- | --- | --- | --- |
| product / base (red in CI, frozen) | `abd870c5` composite | `abd870c50122a64683c2ed2924db77a3bb0bd600` | object present locally; not touched |
| upstream base | `7e596ee0` | `7e596ee06d73f1f11fa12886d4c11f9507e66c86` | ancestor of `abd870c5` (merge-base) |
| fork reference (cont-v9 line) | `151019db` | `151019dbc95e8ee937afd07ba60759cd1ec2d14e` | ancestor of `abd870c5`; descendant of `7e596ee0` |
| this lane's branch | `codeagent/attr-47101179775-tooling` | see `git log` of this branch; pushed at every checkpoint | yes at each push |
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

RESULTS_PLACEHOLDER

## Summary by class

SUMMARY_PLACEHOLDER
