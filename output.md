# attr-47101179775-product: Mode-B 47101179775 reds on composite `abd870c5`, attributed against upstream `7e596ee0`

Lane: `codeagent/attr-47101179775-product` (read-only toward every shared ref; this branch carries `output.md` and data files only).
Dispatched by 🌿 frond-scribe for 🌊 Ronan's GATES hold on `abd870c5`. Method: focused single-worker controls per file at both SHAs,
CI's inputs matched first (Node 26.12.1, umask 022, no forced color), then one CI input changed at a time.

## Named refs

| category | ref | resolution |
| --- | --- | --- |
| product (red in CI) | `abd870c50122a64683c2ed2924db77a3bb0bd600` | frozen under GATES, not touched; scratch worktree `/tmp/attr-47101179775.XyRUEF/cand` |
| upstream base | `7e596ee06d73f1f11fa12886d4c11f9507e66c86` | scratch worktree `/tmp/attr-47101179775.XyRUEF/up`; `7e596ee0` is an ancestor of `151019db` and of `abd870c5` |
| fork reference (cont-v9 line) | `151019dbc95e8ee937afd07ba60759cd1ec2d14e` | scratch worktree `/tmp/attr-47101179775.XyRUEF/fork`; 23 first-parent commits below `abd870c5` |
| lane branch | `codeagent/attr-47101179775-product` | published unchanged at `abd870c50122a64683c2ed2924db77a3bb0bd600` (local = tracking = server, checked with `git ls-remote`) before any evidence commit; evidence commits follow on top |
| CI / workflow ref | Mode-B run 47101179775 = `karmaterminal/openclaw-bootstrap@844e500c3ea3abdaca913a2bbbbc49f84b496c8f` (`headSha`, branch `ronan/modeb-pin-844e500c`), product `-f ref=abd870c50122a64683c2ed2924db77a3bb0bd600` | both SHAs read from the run's API record and `aggregate-summary.json` |
| presentation ref | N/A | |
| docs / proof ref | N/A | |

Dependencies: `deps-sentinels/upstream-7e596ee0` (`pnpm-lock.yaml` sha256 `15febdc4ab511c01…`, identical at `7e596ee0`, `151019db` and `abd870c5`), hardlinked into
each scratch worktree. `oc-focused --link-deps-from` linked only the root `node_modules` because the sentinel path is a symlink (its `find` does not
descend one); the 206 nested `node_modules` were hardlinked by hand with the same `cp -al` recipe (`lane-evidence/attr-47101179775-product/deps-sentinel-realpath.txt`).
No `pnpm install`, no raw vitest. The dispatcher worktree's `node_modules` symlink (to the live clone, different lockfile) was removed first.

## CI inputs matched, with proof

- Runtime: a throwaway probe test run through `oc-focused` in both worktrees printed
  `ATTR_RUNTIME_PROBE {"version":"v26.12.1","bun":null,"execPath":"/home/figs/.nvm/versions/node/v26.12.1/bin/node","arch":"arm64","umask":"22"}`
  (`lane-evidence/attr-47101179775-product/runs/probe-{cand,up}/`). Every control sets `OPENCLAW_VITEST_RUNTIME=node`, PATH to nvm Node 26.12.1
  (CI: `actions/setup-node` `node-version: 26.12.1`), `umask 022`, `NO_COLOR=1 FORCE_COLOR=0`, one Vitest worker, inside
  `systemd-run --user --scope -p CPUQuota=200%`.
- Host: ronan, aarch64. CI ran 5 of the 14 files on x86_64 pods (compact-large-42, -38, -30, -11, extension-providers) and 9 on aarch64 pods;
  the `=== ENV` line of each shard is recorded per file in `lane-evidence/attr-47101179775-product/ci/*.ci.txt`. No row below depends on x86_64-vs-aarch64
  except the browser row, where CI's aarch64 pod and ronan agree.
- CI side: failing rows, slice, first error and shard test counts were taken from the run's own batch artifacts
  (`openclaw-local-ci-batch-<batch>-abd870c50122`, `gate-test-shard-<shard>.log`), not from the aggregate; mapping in `ci/shard-batch-map.tsv`.
- Every control's executed test count is on its row; `oc-focused` refuses to credit a run with no Vitest summary, no file, or a failed suite.

## Rows (one per file)

Columns: CI = failing tests in Mode-B (slice, pod arch); then the focused control at `abd870c5` (cand) and `7e596ee0` (up), failing titles compared
with CI's by `tools/compare-titles.sh`; then the one-input control when both baselines were green. Logs: `lane-evidence/attr-47101179775-product/runs/<label>/<file>.log`.

| # | file | CI red [n] (slice, arch) | first error (CI) | cand `abd870c5` | up `7e596ee0` | class | one-input control (both SHAs) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `src/gateway/server-startup-handler-prewarm.test.ts` | 17 rows: all prewarm cases incl. 2 × `120121ms` timeouts (`agentic-control-plane-startup-core`, x86_64) | `expected [] to deeply equal [ 'session-history-worker', …(7) ]` at `:151` (prewarm never ran) | PASS 22/22 | PASS 22/22 | **CI-ENV** (cgroup memory limit) | `MemoryMax=32G` on the scope → RED 17/22 at both, same 17 titles as CI (`memmax32g-{cand,up}`) |
| 2 | `src/gateway/server-runtime-services.maintenance.test.ts` | 2: `runs optional maintenance with an unbounded process memory limit`, `warms after readiness, repeats, and cancels with its Gateway` (`…startup-health-runtime`, aarch64) | `expected "vi.fn()" to be called once, but got 0 times` at `:137` | PASS 9/9 | PASS 9/9 | **CI-ENV** (cgroup memory limit) | `MemoryMax=32G` → RED 2/9 at both, same titles |
| 3 | `src/gateway/server.subagent-result-verbatim.product.test.ts` | 1: `keeps a child result from closing or reopening the requester's data block` 5086 ms (`…runtime-state-hosted-2`, x86_64) | `agent.wait` resolved `status: "error"`, expected `"ok"` at `:106` | PASS 2/2 | PASS 2/2 | **BATCH-ONLY** | 3 more runs at cand: PASS 2/2, 2/2, 2/2 (`verbatim3x-{1,2,3}`); `MemoryMax=32G` at cand: PASS 2/2 (`verbatim-memmax32g-cand`). No env input tried reproduces it; the CI slice ran under load on a 32-cpu x86_64 pod (5086 ms). The old candidate; a separate lane replays its whole shard, not this one |
| 4 | `src/gateway/server-database-page-cache.test.ts` | 4: `warms eligible databases` (postgres/sqlite, sqlite/postgres, sqlite/sqlite `pressure=undefined`; sqlite/sqlite `pressure=during`) (`…runtime-server-hosted-2`, x86_64) | `expected [] to deeply equal [ …sqlite paths ]` at `:120` (no warm reads) | RED 2/6 but **other** titles (`pressure=before`, `pressure=during`); CI's `pressure=undefined` rows green | RED 2/6, identical to cand | **CI-ENV** (cgroup memory limit) for CI's 4 rows; ronan's own 2 reds are the same mechanism inverted, equal at both SHAs | `MemoryMax=32G` → RED 4/6 at both, same 4 titles as CI |
| 5 | `src/auto-reply/reply/queue.drain-restart.test.ts` | 3: `retires queued followups and callbacks when restart shutdown commits`, `preserves a claimed input for typed shutdown cancellation when restart begins inside/outside the turn` (`auto-reply-reply-state-routing`, x86_64) | `expected undefined to deeply equal [ { enqueuedAt… } ]` at `:460`/`:502`: the queue is gone right after `markGatewayRestartDraining()` | RED 3/34, same 3 titles as CI | PASS 34/34 | **COMPOSITE** — layer cont-v9 (RED 3/34 at `151019db`) | n/a; owner below, proven by counterfactual A |
| 6 | `src/auto-reply/reply/agent-runner-steer-adoption.question-recovery.test.ts` | 1: `settles older steering without replaying younger accepted input: withdrawn` (`auto-reply-reply-agent-runner`, aarch64) | `expected "vi.fn()" to not be called at all, but actually been called 1 times` (`abandoned`) at `:407` | RED 1/16, same title as CI | PASS 16/16 | **COMPOSITE** — layer cont-v9 (RED 1/16 at `151019db`) | n/a; owners below |
| 7 | `src/agents/worktrees/filesystem-native.test.ts` | 1: `preserves native mode across ReFS copies on a reused worker` (`agentic-agents-support-hosted-4`, aarch64) | `Bun revision verification failed: spawnSync bun ENOENT` from `requirePinnedBun` (`scripts/lib/pinned-bun.mts:189`) | PASS 2 (+12 skipped)/14 | PASS 2 (+12 skipped)/14 | **CI-ENV** (`CI=true` with no `bun` on PATH; known family) | `CI=true` → RED 1/14 at both, same title (`citrue-{cand,up}`) |
| 8 | `src/agents/prompt-cache-keep-warm.test.ts` | 1: `defers keep-warm session recovery until host memory returns` (`agentic-agents-core-runtime`, aarch64) | `expected 70000 to be Infinity` at `:147` | PASS 8/8 | PASS 8/8 | **CI-ENV** (cgroup memory limit) | `MemoryMax=32G` → RED 1/8 at both, same title |
| 9 | `src/cron/maintenance.test.ts` | 3: `runs Gateway retention after memory pressure clears` (pressure=host/none/process) (`core-runtime-cron-parallel-core`, aarch64) | `expected { id: 'terminal', …(13) } to be undefined` at `:124` (retention never ran) | RED 1/6, **other** assertion (`pressure=process`: `admission … toHaveLength(0)` got 1 at `:111`); CI's host/none rows green | RED 1/6, identical to cand | **CI-ENV** (cgroup memory limit) for CI's 3 rows; ronan's own red is the inverted mechanism, equal at both SHAs | `MemoryMax=32G` → RED 3/6 at both, same 3 titles as CI |
| 10 | `src/commands/doctor-session-transcript-labels.reuse.test.ts` | 1: `does not scan unchanged retained history twice across update passes` (`agentic-commands-doctor-sessions-cron`, x86_64) | `expected undefined to be defined` at `:188` (`consumeUpdateDoctorHistoricalScans`) | PASS 24/24 | PASS 24/24 | **CI-ENV** (environment-size bound; known family) | a 30 KiB `FILLER` env var → RED 1/24 at both, same title (`envpad30k-{cand,up}`). The shard's exact `groups` JSON alone (27,974 B, `OPENCLAW_NODE_TEST_GROUPS_JSON`) stayed green at both: the bound is on the total env, and the pod's remaining env is not captured |
| 11 | `extensions/anthropic/session-catalog-transcript.test.ts` | 2: `pages deeply nested Claude content/metadata without losing text` (`extension-providers`, x86_64) | `toMatchObject` missing `"truncated": true` at `:34` | RED 2/2, same titles and same first error | RED 2/2, same | **UPSTREAM-CARRIED** | — |
| 12 | `extensions/browser/src/browser/chrome.headless-cleanup.test.ts` | 4: darwin cache shell ×2, `recovers stale cache browser … websocket_health_command_timeout` ×2 (`extension-browser`, aarch64) | `expected undefined to be '…chrome-mac-arm64/…'` at `:238`; `No supported browser found` | RED 4/45, same titles and errors | RED 4/45, same | **UPSTREAM-CARRIED** (the known non-Apple-aarch64 arch family: `chrome.playwright-cache.ts` picks arm64 only for an "Apple" cpu model; CI's pod and ronan are both non-Apple aarch64) | — |
| 13 | `extensions/telegram/src/telegram-ingress-worker.test.ts` | 1: `starts from an existing source entry with runtime-appropriate TypeScript support` (`extension-telegram`, aarch64) | `execArgv` is `["--import", "file://…/.artifacts/vitest-workers/run-*/dist/infra/runtime-worker-loader.js"]`, test expects `StringContaining "tsx"` at `:50` | RED 1/5, same title and error (local path `run-cache-1`) | RED 1/5, same (`run-cache-0`) | **UPSTREAM-CARRIED** (Node + compiled vitest workers) | — |
| 14 | `ui/src/test-helpers/new-session-page-opener.node.test.ts` | 1: `captures New Session failures before closing their contexts and starting the next test` (`core-runtime-media-ui-2`, aarch64) | child Vitest report `numFailedTests: 0, numPassedTests: 0` (expected 1/1) at `:112`; same slice logged `Chromium is required for paint proof` | PASS 1/1 | PASS 1/1 | **CI-ENV** (no runnable Chromium on the pod) | `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/tmp/attr-47101179775.XyRUEF/no-such-chromium` (the resolver's override, standing in for a pod with neither a Playwright cache nor a system browser) → RED 1/1 at both with CI's exact assertion (`numFailedTests: 0, numPassedTests: 0`), `nochromium-{cand,up}`. Scratch `HOME` alone did not reproduce: ronan falls back to `/usr/bin/chromium-browser` and `/snap/bin/chromium`, which `ui/src/test-helpers/playwright-chromium.ts` lists as system candidates |

### The cgroup memory-limit family (rows 1, 2, 4, 8, 9): mechanism

`src/infra/host-memory.ts` `isMemoryPressureHigh()` on Linux/Node reads the real cgroup-v2 leaf (`/proc/self/cgroup`, `/proc/self/mountinfo`,
`memory.max`, `memory.high`, `memory.current`, `memory.stat`) before it consults `process.constrainedMemory()` / `process.availableMemory()`.
The five tests mock `os.totalmem` (1 GiB or 353 MiB), `os.freemem`, `process.constrainedMemory` and `process.availableMemory`, but not the cgroup files.
On the ARC pod the leaf has `memory.max = 34359738368` (32 GiB; the shard's own `bundle-resources.json` says
`"memory":"cgroup memory.max 34359738368 bytes"`), which is larger than the mocked `os.totalmem()`, so `readLeafCgroupMemory` returns
`availableBytes = os.freemem()` (the mock, ≤ 1 GiB) against `limitBytes = 32 GiB`: `1 GiB <= 0.2 × 32 GiB` is true and every optional-work gate reports
pressure. Prewarm, page-cache warming, post-ready maintenance, keep-warm recovery and cron retention all skip, which is exactly each CI first error.
On ronan the user scope has `memory.max = max`, so the leaf path yields `limitBytes = Infinity` and no pressure is ever reported; that is also why the
tests that *expect* pressure (`page-cache pressure=before/during`, `cron pressure=process`) are red on ronan at both SHAs. Reproduced by the one input
`systemd-run --user --scope -p MemoryMax=32G` (the scope's leaf then reads `memory.max 34359738368`, mountinfo root `/`, like the pod): CI's exact
titles at `7e596ee0` and `abd870c5` alike. Same code at both SHAs (`git diff 7e596ee0 abd870c5 -- src/infra/host-memory.ts` is empty).

## COMPOSITE rows

### Row 5: `src/auto-reply/reply/queue.drain-restart.test.ts` — layer cont-v9, owner `c5eefd7ec6`

- Red at `abd870c5` (3/34) and at `151019db` (3/34), green at `7e596ee0` (34/34): the cont-v9 line owns it, not #1001-open, #1594 or memory-core.
- Mechanism: the composite's `src/sessions/session-controller.mailbox-cleanup.ts` keeps `bindSessionControllerMailboxRestartDrain()`, an abort listener on
  the Gateway restart-drain signal that clears every mailbox's waiting inputs with `createAgentRunRestartAbortError()`. `markGatewayRestartDraining()`
  aborts that signal, so the queued input is retired synchronously and `getExistingFollowupQueue(key)` is already `undefined` at `:460`, where upstream's test
  expects the queue to survive until `stopSession`.
- Upstream history: the binding existed upstream (present at `79ab1c4907` and `7fdf69f5e6`) and was removed by upstream
  `9344233e7a` "refactor: resume running sessions after graceful restarts (#185730)" (2026-10-28), which also rewrote this test (+16/−1) and
  deleted 52 lines of `mailbox-cleanup.ts` and the 2-line call in `mailbox.ts`. `7e596ee0` has no `bindSessionControllerMailboxRestartDrain` anywhere.
- Fork history: the j14 merge `7c4e1d76c8` (2026-11-11) took upstream's removal of the call but kept the dead definition in `mailbox-cleanup.ts`
  (symbol in 1 file). The same day, **`c5eefd7ec6c2ae37852af061e284eff093a7a032` "Restore live restart recovery and mailbox drain hooks"
  (rune-dandelion-cult, 2026-11-11)** re-added the import and the `bindSessionControllerMailboxRestartDrain();` call in
  `src/sessions/session-controller.mailbox.ts` (+2 lines there; the commit's other +9 lines are in `src/config/sessions/`). Every later merge
  (`64fcf01c06` cont-v8, `4b5941d606` cont-v9 = merge of upstream `7e596ee0`, `151019db`, `abd870c5`) carries it (symbol in 2 files).
- Owning diff: `git log 7e596ee0..abd870c5 -- src/sessions/session-controller.mailbox-cleanup.ts src/auto-reply/reply/queue/lifecycle.ts src/auto-reply/reply/queue/state.ts`
  and the full hunk are in `lane-evidence/attr-47101179775-product/composite/queue.drain-restart.owning.md`.
- Counterfactual A (scratch fork worktree at `151019db`, then restored): commenting out the single `bindSessionControllerMailboxRestartDrain();` call in
  `src/sessions/session-controller.mailbox.ts` → **PASS 34/34** (`runs/cfA-nobind-fork/`). The fork tree was clean afterwards.

### Row 6: `src/auto-reply/reply/agent-runner-steer-adoption.question-recovery.test.ts` — layer cont-v9

- Red at `abd870c5` (1/16) and at `151019db` (1/16), green at `7e596ee0` (16/16): cont-v9 line.
- The test file and `agent-runner-steer-adoption.ts` are byte-identical at all three SHAs. Of the test's direct imports only
  `src/auto-reply/reply/queue/cleanup.ts`, `src/auto-reply/reply/queue/state.ts` and `src/sessions/session-controller.mailbox.ts` differ; the behavior
  is in their dependents (`queue/enqueue.ts`, `queue/lifecycle.ts`, `session-controller.mailbox-source.ts`, `-cleanup.ts`, `-dispatch.ts`).
- Owning diff (`git log 7e596ee0..abd870c5 -- src/auto-reply/reply/queue/enqueue.ts src/auto-reply/reply/queue/lifecycle.ts src/sessions/session-controller.mailbox-source.ts`,
  non-merge): `38e8d20474` "fix(reply): carry queued-turn cancellation through the reply terminal lifecycle" (gloss, 2026-10-02) introduces
  `releaseBeforeTurnAdoptionRetry` / the `cancelled` settlement that replaces the upstream `onAbandoned` wrapper; `53cb34f058` (2026-10-05),
  `d1c4823226` (2026-10-05), `493d5bf21f` (2026-10-22), `e158913e80`/`0f0f5fb080` (Emeric, 2026-10-23), `fdcec8c5c3`, `ae1554cedf`, `8d6be0e411`,
  `c7ac22aa95`, `462a63025a` (scribe, 2026-11-13). Hunks in `lane-evidence/attr-47101179775-product/composite/steer-adoption.question-recovery.owning.md`.
  None of these symbols ever existed upstream (`releaseBeforeTurnAdoptionRetry`, `cancelFollowupRunLifecycle`: 0 files at `79ab1c4907`, `7fdf69f5e6`, `7e596ee0`).
- Counterfactual swaps in the fork worktree at `151019db` (upstream `7e596ee0`'s file(s) dropped in, test run, tree restored; `runs/cfB-*`, `runs/cf-steer-*`):
  `session-controller.mailbox-source.ts` → RED 1/16; `session-controller.mailbox.ts` → RED; `queue/enqueue.ts` → RED; `session-controller.mailbox-dispatch.ts` → RED;
  `queue/cleanup.ts` → RED; `queue/lifecycle.ts`+`queue/state.ts` → RUN-BROKEN (compiled-worker build fails: composite siblings import the fork-only exports);
  `session-controller.mailbox-cleanup.ts` → RUN-BROKEN; all ten queue/mailbox files at once → RUN-BROKEN. So no single file carries this red; it lives in the
  interplay of the cont-v9 queued-turn cancellation delta (`38e8d20474` and successors). Layer is settled (cont-v9); the exact commit is not isolated by this lane.

## Summary by class

| class | files | rows |
| --- | --- | --- |
| UPSTREAM-CARRIED | 3 | 11 anthropic session-catalog-transcript, 12 browser chrome.headless-cleanup, 13 telegram-ingress-worker |
| COMPOSITE (cont-v9 layer) | 2 | 5 queue.drain-restart (owner `c5eefd7ec6`), 6 agent-runner-steer-adoption.question-recovery (owners `38e8d20474` and successors) |
| CI-ENV | 8 | 1, 2, 4, 8, 9 (pod cgroup `memory.max` 32 GiB), 7 (`CI=true` without `bun`), 10 (env ≥ 30 KiB), 14 (no runnable Chromium) |
| BATCH-ONLY | 1 | 3 server.subagent-result-verbatim.product (4/4 green at cand, plus green under `MemoryMax=32G`) |
| RUNTIME-MISMATCH / RED-RUN-BROKEN | 0 | every control ran on Node 26.12.1 with the file's full test count |

## Pending
None. Every row above has its control run; see `runs/` for the logs of each label named.

## Exact commands
- Per-file control: `lane-evidence/attr-47101179775-product/tools/run-control.sh <worktree> <label> <file>` →
  `systemd-run --user --scope -p CPUQuota=200% -- oc-focused --worktree <wt> --link-deps-from …/deps-sentinels/upstream-7e596ee0 <file>`
  (= `node scripts/run-vitest.mjs run --config <planned> --maxWorkers=1 <file>` with the planner's include file).
- One-input controls: `tools/run-control-scope.sh <worktree> <label> "<systemd property>" <file> [K=V …]`.
- Title comparison: `tools/compare-titles.sh <label> <file>`; CI extracts: `tools/` + `ci/*.ci.txt`.
- Scratch root (left in place): `/tmp/attr-47101179775.XyRUEF` (`cand`, `up`, `fork` worktrees; `artifacts/` = 13 downloaded batch artifacts).
