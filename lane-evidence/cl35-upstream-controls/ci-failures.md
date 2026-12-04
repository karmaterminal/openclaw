# CI failing tests and first errors — Mode-B 47289609667, shard `compact-large-35`, product `16d33a13897316d4cb92949901f57079fbb988f3`

Source: `gate-test-shard-compact-large-35.log` (ANSI stripped) in the aggregate artifact; `summary.json` lists the same 23 rows.

Blob ids of the seven test files (identical at 16d33a13 / 7e596ee0 / 151019db): `package-update-permission-drift` 1e908722c50a, `update-retained-runtime-imports.process` bc974aaba68e, `update-startup-cached` 47c3cdf2d3d8, `update-startup.campaign-apply-error` e36e45422f10, `update-startup-schedule` 180afdc99448, `update-startup` 019454d647a6, `worker-task-pool.memory` 2aa394cbe53c.

- **unit-fast src/infra/worker-task-pool.memory.test.ts > collects a completed large external payload while keeping the bounded worker warm**
  ```
  AssertionError: expected 68301847 to be less than 34747415
   ❯ src/infra/worker-task-pool.memory.test.ts:45:29
  ```
- **infra src/infra/package-update-permission-drift.test.ts > publication permission drift > repairs a recursive named-user POSIX ACL**
  ```
  Error: spawnSync setfacl ENOENT
   ❯ src/infra/package-update-permission-drift.test.ts:124:5
  ```
- **infra src/infra/update-retained-runtime-imports.process.test.ts > keeps bun late imports on the old generation through replacement and CLI teardown**
  ```
  Error: [openclaw] CI job core-runtime-infra-system-runtime-hosted-2: Bun revision verification failed: spawnSync bun ENOENT. Run .github/actions/setup-test-bun before tests.
   ❯ requirePinnedBun scripts/lib/pinned-bun.mts:189:13
   ❯ src/infra/update-retained-runtime-imports.process.test.ts:211:23
  Caused by: Error: spawnSync bun ENOENT
   ❯ requirePinnedBun scripts/lib/pinned-bun.mts:180:24
   ❯ src/infra/update-retained-runtime-imports.process.test.ts:211:23
  ```
- **infra src/infra/update-startup-cached.test.ts > re-reads a refreshed telemetry cache on the hourly stable schedule**
  ```
  AssertionError: expected null to deeply equal { currentVersion: '1.0.0', …(2) }
  - Expected:
  {
    "channel": "latest",
    "currentVersion": "1.0.0",
    "latestVersion": "2.0.0",
  }
  + Received:
  ```
- **infra src/infra/update-startup-schedule.test.ts > uses sub-hourly windows, skips clock jumps, and rearms hot schedule changes**
  ```
  AssertionError: expected undefined to be 'countdown' // Object.is equality
  - Expected:
  "countdown"
  + Received:
  undefined
   ❯ src/infra/update-startup-schedule.test.ts:161:48
  ```
- **infra src/infra/update-startup.campaign-apply-error.test.ts > scheduled update discovery and application > reports a failed background update check and keeps its next check scheduled**
  ```
  AssertionError: expected "vi.fn()" to be called once with arguments: [ …(2) ]
  Number of calls: 0
   ❯ src/infra/update-startup.campaign-apply-error.test.ts:107:18
  ```
- **infra src/infra/update-startup.campaign-apply-error.test.ts > scheduled update discovery and application > rediscovers the installation after a returned failure on the next scheduled check**
  ```
  AssertionError: expected "vi.fn()" to be called once with arguments: [ …(2) ]
  Number of calls: 0
   ❯ src/infra/update-startup.campaign-apply-error.test.ts:127:18
  ```
- **infra src/infra/update-startup.campaign-apply-error.test.ts > scheduled update discovery and application > returns cleanup before slow dev git discovery schedules a campaign**
  ```
  Error: Test timed out in 120000ms.
  If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".
   ❯ src/infra/update-startup.campaign-apply-error.test.ts:143:3
  ```
- **infra src/infra/update-startup.campaign-apply-error.test.ts > scheduled update discovery and application > records and logs sentinel-read failure (SQLITE_READONLY)**
  ```
  Error: Git facts unavailable
   ❯ prepareStartupUpdateInstall src/infra/update-install-status.ts:95:11
   ❯ runGatewayUpdateCheckOwned src/infra/update-startup.ts:433:7
   ❯ src/infra/update-check-lifecycle.ts:51:14
  ```
- **infra src/infra/update-startup.campaign-apply-error.test.ts > scheduled update discovery and application > logs stable registry failure without recording a completed check: {"error":"HTTP 503"}**
- **infra src/infra/update-startup.campaign-apply-error.test.ts > scheduled update discovery and application > logs beta registry failure without recording a completed check: {"error":"TypeError: fetch failed"}**
- **infra src/infra/update-startup.campaign-apply-error.test.ts > scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"selector_query_failed"}**
- **infra src/infra/update-startup.campaign-apply-error.test.ts > scheduled update discovery and application > logs extended-stable registry failure without recording a completed check: {"reason":"exact_package_mismatch"}**
  ```
  AssertionError: expected "vi.fn()" to be called once with arguments: [ …(2) ]
  Number of calls: 0
   ❯ src/infra/update-startup.campaign-apply-error.test.ts:258:20
  ```
- **infra src/infra/update-startup.test.ts > update-startup > aborts and joins the active commits read before stopping**
- **infra src/infra/update-startup.test.ts > update-startup > aborts and joins the active catalog read before stopping**
  ```
  Error: Test timed out in 120000ms.
  If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".
   ❯ src/infra/update-startup.test.ts:902:42
  ```
- **infra src/infra/update-startup.test.ts > update-startup > schedules enabled dev git checks hourly**
  ```
  AssertionError: expected "vi.fn()" to be called 2 times, but got 0 times
   ❯ src/infra/update-startup.test.ts:971:31
  ```
- **infra src/infra/update-startup.test.ts > update-startup > uses current config for scheduled update and catalog checks**
  ```
  AssertionError: expected undefined to be 'beta' // Object.is equality
  - Expected:
  "beta"
  + Received:
  undefined
   ❯ src/infra/update-startup.test.ts:985:42
  ```
- **infra src/infra/update-startup.test.ts > update-startup > drains stopped discovery before a replacement scheduler**
  ```
  Error: Test timed out in 120000ms.
  If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".
   ❯ src/infra/update-startup.test.ts:1084:3
  ```
- **infra src/infra/update-startup.test.ts > update-startup > does not publish triage from a stopped scheduler over a newer restart**
  ```
  Error: Test timed out in 120000ms.
  If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".
   ❯ src/infra/update-startup.test.ts:1127:3
  ```
- **infra src/infra/update-startup.test.ts > update-startup > defers stable auto-update until rollout window is due**
  ```
  AssertionError: expected "vi.fn()" to be called once with arguments: [ ObjectContaining{…} ]
  Number of calls: 0
   ❯ src/infra/update-startup.test.ts:1171:27
  ```
- **infra src/infra/update-startup.test.ts > update-startup > ends a held stable campaign when its replacement target is not yet due**
  ```
  AssertionError: expected false to be true // Object.is equality
  - Expected
  + Received
  - true
  + false
   ❯ src/infra/update-startup.test.ts:1195:31
  ```
- **infra src/infra/update-startup.test.ts > update-startup > uses the remaining stored TTL after a fresh startup check when adoption is unchanged**
- **infra src/infra/update-startup.test.ts > update-startup > uses the remaining stored TTL after a fresh startup check when adoption is failed**
  ```
  AssertionError: expected "vi.fn()" to be called 1 times, but got 0 times
   ❯ src/infra/update-startup.test.ts:1319:30
  ```
