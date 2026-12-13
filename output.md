# Mode-B Run 49056777356 Failure Classification (CHECKPOINT — IN PROGRESS)

> **Binding:** `karmaterminal/openclaw#1607` | **Status:** Partial checkpoint after Node 26.12.1 batch 1/2 (unresolved rows marked `UNKNOWN`).

> **Gate note:** Even an inherited or ENV/ARC classification does **not** turn run `49056777356` green; any fixes landing after `d1c096a2` require a final exact-composite Mode-B run.

## Named-Ref Contract

| category | ref | full SHA | equality |
| --- | --- | --- | --- |
| product / composite | `d1c096a2` | `d1c096a291007a9af6c31c04ccbb3e1acf746ef6` | local = tracking = origin (`codeagent/modeb-classify-d1c096a2`) |
| j16 base (upstream absorbed) | `32bc8f84` | `32bc8f84d37534776481e23fa6a0635d97783899` | local detached wt `/tmp/modeb-wt-32bc8f84` |
| upstream base | `ab688f05` | `ab688f05b5fc4dd8f457966e5dfe76aa1a530df1` | local detached wt `/tmp/modeb-wt-ab688f05` |
| pure layer parent of composite | `codeagent/j16-pure` parent | `e354fafc80bdd24d85d4598b1385a745a357bc4c` | `d1c096a2^2` |
| safe lane branch | `codeagent/modeb-classify-d1c096a2` | pushed to `origin` | published before evidence |
| CI / workflow ref (diagnostic run `49056777356`) | `karmaterminal/openclaw-bootstrap` | `6e44ba8396cbdd9e2fa89b884165c88b62a6df04` | from `aggregate-summary.json` |
| presentation / docs / proof ref | `N/A` | `N/A` | read-only classify lane |

## 156 Failed ↔ 120 Deterministic Failure Reconciliation

Denominator: `aggregate-summary.json` full-suite tally (`tests.passed = 294146`, `tests.failed = 156`, `flakes_greened = 0`, `deterministic_failures = 120`, `142/142` routed shards, `42` distinct test files; note `failing-files.txt` groups 4 `gateway-server-parallel` files into 1 line).

- **120** unique deterministic failure rows in `failed-details.tsv` / `aggregate-summary.json` (`flakes_greened = 0`; 0 flakes greened on retry).
- **+39** duplicate summary-line double-counts on the 4 failing `tooling` shards (`vitest.tooling.config.ts`), where Vitest emitted its `Test Files` / `Tests N failed` summary block **twice** inside `[shard:...]` and the Mode-B log parser summed both lines while `failed_details` deduplicated:
  - `compact-small-46` (`core-tooling-4-hosted-2`): `25 × 2 = 50` (**+25**)
  - `compact-small-48` (`core-tooling-8-hosted-2`): `2 × 2 = 4` (**+2**)
  - `compact-small-50` (`core-tooling-2-hosted-3`): `3 × 2 = 6` (**+3**)
  - `compact-small-38` (`core-tooling-9-hosted-3`): `9 × 2 = 18` (**+9**)
- **-3** file-level (module-load/collection) suite failures on 2 `ui` shards where `Test Files` reported failed suites with `0` individual `Tests ... failed` (top-level `AssertionError: Chromium is required for paint proof`), so they contribute 3 rows to `deterministic_failures` (120) and `0` to `tests.failed` (156):
  - `compact-large-36` (`core-runtime-media-ui-3`): 2 file-level failures (`ui/src/styles/background-invalidation.node.test.ts`, `ui/src/styles/incognito-shade.browser.test.ts`), `tests.failed = 0` (**-2**)
  - `compact-large-30` (`core-runtime-media-ui-1`): 1 file-level failure (`ui/src/styles/session-row-tint.node.test.ts`), `tests.failed = 0` (**-1**)
- **Exact reconciliation:** `120 + 39 - 3 = 156`.

## Running Totals by Class (120 deterministic rows / 42 distinct files)

| class | rows (of 120) | files (of 42) |
| --- | ---: | ---: |
| `OURS` | 8 | 5 |
| `J16-JUMP` | 1 | 1 |
| `INHERITED-UPSTREAM (provisional)` | 13 | 5 |
| `ENV/ARC (provisional)` | 18 | 12 |
| `UNKNOWN` | 80 | 19 |
| **TOTAL** | **120** | **42** |

## Test File Classification Table (42 files / 120 rows)

| file | rows | ARC shard | class | owner lane | evidence |
| --- | ---: | --- | --- | --- | --- |
| `extensions/anthropic/session-catalog-transcript.test.ts` | 2 | `extension-providers` | `UNKNOWN` | - | local Node 26.12.1 FAIL at `d1c096a2` (Tests  2 failed (2)); PASS under Bun at `d1c096a2` & `32bc8f84`; Node 26.12.1 base comparison at `32bc8f84`/`ab688f05` pending |
| `extensions/browser/src/browser/chrome.headless-cleanup.test.ts` | 4 | `extension-browser` | `INHERITED-UPSTREAM (provisional)` | - | local Bun 1-worker: FAIL at `d1c096a2`, `32bc8f84`, and `ab688f05` (Tests  4 failed | 44 passed (48)); Node 26.12.1 + ARC base comparison pending |
| `extensions/memory-core/src/workspace-file-mode.test.ts` | 1 | `extension-database-workers` | `ENV/ARC (provisional)` | - | ARC missing `setfacl` (`spawnSync setfacl ENOENT`); passes locally at `d1c096a2` & `32bc8f84` |
| `extensions/telegram/src/telegram-ingress-supersede.test.ts` | 3 | `extension-database-workers` | `INHERITED-UPSTREAM (provisional)` | - | local Bun 1-worker: FAIL at `d1c096a2`, `32bc8f84`, and `ab688f05` (Tests  3 failed | 12 passed (15)); Node 26.12.1 + ARC base comparison pending |
| `extensions/tlon/src/monitor/index.test.ts` | 1 | `extension-database-workers` | `UNKNOWN` | - | local Node 26.12.1 FAIL at `d1c096a2` (Tests  1 failed | 19 passed (20)); PASS under Bun at `d1c096a2` & `32bc8f84`; Node 26.12.1 base comparison at `32bc8f84`/`ab688f05` pending |
| `src/agents/code-mode-node.test.ts` | 1 | `compact-large-32` | `ENV/ARC (provisional)` | - | ARC missing `strace` (`spawn strace ENOENT`); passes locally at `d1c096a2` & `32bc8f84` |
| `src/agents/harness/host-capability.retention.test.ts` | 1 | `compact-large-28` | `UNKNOWN` | - | local Node 26.12.1 FAIL at `d1c096a2` (Tests  1 failed (1)); PASS under Bun at `d1c096a2` & `32bc8f84`; Node 26.12.1 base comparison at `32bc8f84`/`ab688f05` pending |
| `src/agents/subagents/registry/subagent-registry-sweeper-lifecycle.test.ts` | 1 | `compact-large-15` | `J16-JUMP` | - | local Bun 1-worker: FAIL at `d1c096a2` & `32bc8f84`, PASS at `ab688f05` (Tests  11 passed (11)) |
| `src/agents/system-prompt.inventory-snapshot.test.ts` | 2 | `compact-large-34` | `OURS` | TBD (tracing next) | local Bun 1-worker: FAIL at `d1c096a2` (Tests  2 failed | 3 passed (5)), PASS at `32bc8f84` (Tests  3 passed (3)) |
| `src/agents/tools/continuation-tools-registration.test.ts` | 2 | `compact-large-14` | `OURS` | TBD (tracing next) | local Bun 1-worker: FAIL at `d1c096a2` (Tests  2 failed | 11 passed (13)), PASS at `32bc8f84` (Tests  13 passed (13)) |
| `src/agents/worktrees/filesystem-native.test.ts` | 1 | `compact-large-35` | `ENV/ARC (provisional)` | - | ARC missing `bun` (`requirePinnedBun`: `spawnSync bun ENOENT`); passes locally at `d1c096a2` & `32bc8f84` |
| `src/cli/help-exit.process.test.ts` | 1 | `compact-small-10` | `UNKNOWN` | - | local PASS under both Bun 1.4.5 and Node 26.12.1 at `d1c096a2` & Bun at `32bc8f84`; ARC shard failure cause under investigation |
| `src/cli/update-cli/update-command-retained-restart.test.ts` | 5 | `compact-small-6` | `ENV/ARC (provisional)` | - | ARC container lacks systemd user D-Bus (`busctl --user machine Manager.Version: Protocol error`); passes locally at `d1c096a2` & `32bc8f84` |
| `src/gateway/gateway-cli-backend.connect.test.ts` | 2 | `compact-large-22` | `INHERITED-UPSTREAM (provisional)` | - | local Bun 1-worker: FAIL at `d1c096a2`, `32bc8f84`, and `ab688f05` (Tests  2 failed (2)); Node 26.12.1 + ARC base comparison pending |
| `src/gateway/server-runtime-services.maintenance.test.ts` | 2 | `compact-large-3` | `UNKNOWN` | - | local PASS under both Bun 1.4.5 and Node 26.12.1 at `d1c096a2` & Bun at `32bc8f84`; ARC shard failure cause under investigation |
| `src/gateway/server-startup-handler-prewarm.test.ts` | 10 | `compact-large-10` | `UNKNOWN` | - | local PASS under both Bun 1.4.5 and Node 26.12.1 at `d1c096a2` & Bun at `32bc8f84`; ARC shard failure cause under investigation |
| `src/gateway/server.node-pairing-authz.test.ts` | 3 | `compact-large-28` | `INHERITED-UPSTREAM (provisional)` | - | local Bun 1-worker: FAIL at `d1c096a2`, `32bc8f84`, and `ab688f05` (Tests  3 failed | 15 passed (18)); Node 26.12.1 + ARC base comparison pending |
| `src/gateway/server.node-version-mismatch.test.ts` | 1 | `compact-large-28` | `INHERITED-UPSTREAM (provisional)` | - | local Bun 1-worker: FAIL at `d1c096a2`, `32bc8f84`, and `ab688f05` (Tests  1 failed | 3 passed (4)); Node 26.12.1 + ARC base comparison pending |
| `src/gateway/tool-resolution.computer-run-cleanup.test.ts` | 1 | `compact-large-24` | `UNKNOWN` | - | local Node 26.12.1 FAIL at `d1c096a2` (Tests  1 failed | 1 passed (2)); PASS under Bun at `d1c096a2` & `32bc8f84`; Node 26.12.1 base comparison at `32bc8f84`/`ab688f05` pending |
| `src/infra/backup-sqlite-snapshot.performance.test.ts` | 1 | `compact-large-34` | `UNKNOWN` | - | local PASS under both Bun 1.4.5 and Node 26.12.1 at `d1c096a2` & Bun at `32bc8f84`; ARC shard failure cause under investigation |
| `src/infra/package-update-permission-drift.test.ts` | 1 | `compact-large-37` | `ENV/ARC (provisional)` | - | ARC missing `setfacl` (`spawnSync setfacl ENOENT`); passes locally at `d1c096a2` & `32bc8f84` |
| `src/infra/shell-env.test.ts` | 1 | `compact-large-32` | `UNKNOWN` | - | local PASS under both Bun 1.4.5 and Node 26.12.1 at `d1c096a2` & Bun at `32bc8f84`; ARC shard failure cause under investigation |
| `src/infra/update-retained-runtime-imports.process.test.ts` | 1 | `compact-large-37` | `ENV/ARC (provisional)` | - | ARC missing `bun` (`requirePinnedBun`: `spawnSync bun ENOENT`); passes locally at `d1c096a2` & `32bc8f84` |
| `src/infra/update-startup-cached.test.ts` | 1 | `compact-large-37` | `UNKNOWN` | - | local PASS under both Bun 1.4.5 and Node 26.12.1 at `d1c096a2` & Bun at `32bc8f84`; ARC shard failure cause under investigation |
| `src/infra/update-startup-schedule.test.ts` | 1 | `compact-large-37` | `UNKNOWN` | - | local Bun PASS at `d1c096a2` & `32bc8f84`; Node 26.12.1 run pending (batch 2/2) |
| `src/infra/update-startup.campaign-apply-error.test.ts` | 8 | `compact-large-37` | `UNKNOWN` | - | local Bun PASS at `d1c096a2` & `32bc8f84`; Node 26.12.1 run pending (batch 2/2) |
| `src/infra/update-startup.test.ts` | 10 | `compact-large-37` | `UNKNOWN` | - | local Bun PASS at `d1c096a2` & `32bc8f84`; Node 26.12.1 run pending (batch 2/2) |
| `src/plugins/plugin-bundled-reload.test.ts` | 2 | `agentic-plugins` | `UNKNOWN` | - | local Bun PASS at `d1c096a2` & `32bc8f84`; Node 26.12.1 run pending (batch 2/2) |
| `src/plugins/plugin-generation-artifact.native-reference.test.ts` | 1 | `agentic-plugins` | `UNKNOWN` | - | local Bun PASS at `d1c096a2` & `32bc8f84`; Node 26.12.1 run pending (batch 2/2) |
| `src/process/terminal-pty-node.test.ts` | 1 | `compact-large-3` | `ENV/ARC (provisional)` | - | ARC missing `bun` (`requirePinnedBun`: `spawnSync bun ENOENT`); passes locally at `d1c096a2` & `32bc8f84` |
| `src/state/openclaw-agent-db.storage-migration.test.ts` | 1 | `compact-large-16` | `OURS` | TBD (tracing next) | local Bun 1-worker: FAIL at `d1c096a2` (Tests  1 failed | 13 passed (14)), PASS at `32bc8f84` (Tests  14 passed (14)) |
| `src/state/state-upgrade.test.ts` | 2 | `compact-large-15` | `OURS` | TBD (tracing next) | local Bun 1-worker: FAIL at `d1c096a2` (Tests  2 failed | 15 passed (17)), PASS at `32bc8f84` (Tests  17 passed (17)) |
| `test/helpers/openclaw-test-instance.test.ts` | 2 | `compact-small-48` | `UNKNOWN` | - | local Bun PASS at `d1c096a2` & `32bc8f84`; Node 26.12.1 run pending (batch 2/2) |
| `test/scripts-update-gateway-legacy.test.ts` | 9 | `compact-small-38` | `UNKNOWN` | - | local Bun PASS at `d1c096a2` & `32bc8f84`; Node 26.12.1 run pending (batch 2/2) |
| `test/scripts/bun-standalone-codegen.test.ts` | 3 | `compact-small-50` | `ENV/ARC (provisional)` | - | ARC missing `bun` (`requirePinnedBun`: `spawnSync bun ENOENT`); passes locally at `d1c096a2` & `32bc8f84` |
| `test/scripts/plugin-sdk-declaration-budget.test.ts` | 1 | `compact-large-34` | `OURS` | TBD (tracing next) | local Bun 1-worker: FAIL at `d1c096a2` (Tests  1 failed | 2 passed (3)), PASS at `32bc8f84` (Tests  3 passed (3)) |
| `test/scripts/vitest-worker-shutdown.test.ts` | 25 | `compact-small-46` | `UNKNOWN` | - | local Bun PASS at `d1c096a2` & `32bc8f84`; Node 26.12.1 run pending (batch 2/2) |
| `ui/src/lib/widget-input-document.node.test.ts` | 1 | `compact-large-25` | `ENV/ARC (provisional)` | - | ARC missing Playwright Chromium binary (`executable doesn't exist`); passes locally at `d1c096a2` & `32bc8f84` |
| `ui/src/styles/background-invalidation.node.test.ts` | 1 | `compact-large-36` | `ENV/ARC (provisional)` | - | ARC missing Chromium (`Chromium is required for paint proof`); passes locally at `d1c096a2` & `32bc8f84` |
| `ui/src/styles/incognito-shade.browser.test.ts` | 1 | `compact-large-36` | `ENV/ARC (provisional)` | - | ARC missing Chromium (`Chromium is required for paint proof`); passes locally at `d1c096a2` & `32bc8f84` |
| `ui/src/styles/session-row-tint.node.test.ts` | 1 | `compact-large-30` | `ENV/ARC (provisional)` | - | ARC missing Chromium (`Chromium is required for paint proof`); passes locally at `d1c096a2` & `32bc8f84` |
| `ui/src/test-helpers/new-session-page-opener.node.test.ts` | 1 | `compact-large-25` | `UNKNOWN` | - | local Bun PASS at `d1c096a2` & `32bc8f84`; Node 26.12.1 run pending (batch 2/2) |

## Static Check Disposition (6 failed checks of 40 — separate from test rows)

| static check | ARC command | class | evidence |
| --- | --- | --- | --- |
| `lint` | `pnpm lint --threads=8` | `UNKNOWN` | Base comparison at `32bc8f84` vs `d1c096a2` pending |
| `format:check` | `pnpm format:check` | `UNKNOWN` | Base comparison at `32bc8f84` vs `d1c096a2` pending |
| `deadcode:dependencies` | `pnpm deadcode:dependencies` | `UNKNOWN` | Base comparison at `32bc8f84` vs `d1c096a2` pending |
| `deadcode:exports` | `pnpm deadcode:exports` | `UNKNOWN` | Base comparison at `32bc8f84` vs `d1c096a2` pending |
| `check:test-types` | `pnpm check:test-types` | `UNKNOWN` | Base comparison at `32bc8f84` vs `d1c096a2` pending |
| `check:baseline-ratchets` | `pnpm check:baseline-ratchets --base ab688f05b5fc4dd8f457966e5dfe76aa1a530df1 --no-merge-base` | `UNKNOWN` | Base comparison at `32bc8f84` vs `d1c096a2` pending |
