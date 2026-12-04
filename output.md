# attr-47289609667-transcript: attribution of the `user-turn-transcript.recorder.test.ts` red in Mode-B run 47289609667

Lane `codeagent/attr-47289609667-transcript`, read-only toward every shared ref. Dispatched by 🌿 frond-scribe for 🌊's GATES classification of composite `16d33a13`. Written 2026-12-04 on ronan.

## Verdict

| test | class | composite `16d33a13` | upstream `7e596ee0` | CI input that reproduces it |
| --- | --- | --- | --- | --- |
| `src/sessions/user-turn-transcript.recorder.test.ts > createUserTurnTranscriptRecorder > preserves distinct text supplied with late-resolved media` | **BATCH-ONLY** (timing): a pre-existing, upstream-owned race between a main-thread reader continuation and the same handle's re-admission, surfaced once under the bundle's 4-fork contention; **not COMPOSITE** (every file in the throw path is byte-identical to upstream; the composite's `user-turn-transcript.ts` delta is off-path), **not CI-ENV** (every CI input was matched locally and none reproduces it), **not UPSTREAM-CARRIED in the local sense** (green at upstream too) | focused ×5 PASS (25/25 each); same CI shard, same 64 files, 4 workers, CI env: PASS, 921 passed / 11 skipped of 932 = CI's totals, this test ✓ 583 ms | focused ×5 PASS on upstream's own copy of the case (`user-turn-transcript.test.ts:747`, 37/37 each); same shard: PASS, 817 passed / 11 skipped of 828 over the 56 files that exist upstream (the 8 missing are fork-only, including the red file itself) | none |

Only new in this run (✓ in the identical shard of the three earlier runs). The composite's one contribution to the exposure is that it carries this case twice (fork-only `recorder.test.ts` plus upstream's `user-turn-transcript.test.ts:747`), so the scenario runs in two shards per Mode-B instead of one. Left where it is: no product change, nothing to repair in this lane; see "Classification" for the follow-up a fix would need.

## Named refs

| category | ref | full SHA | local / tracking / server |
| --- | --- | --- | --- |
| product (composite, untouched) | `karmaterminal/openclaw` `16d33a13` | `16d33a13897316d4cb92949901f57079fbb988f3` | this worktree HEAD = `origin/codeagent/attr-47289609667-transcript` at dispatch = Mode-B `OPENCLAW_CI_SHA` |
| upstream base | `openclaw/openclaw` `7e596ee0` | `7e596ee06d73f1f11fa12886d4c11f9507e66c86` | local object present; detached worktree `/tmp/attr-47289609667-transcript.YFeygo/upstream-7e596ee0` at that SHA; deps from the realpath of `source/deps-sentinels/upstream-7e596ee0` (its HEAD is the same SHA, lock blob `15febdc4ab51…` = the composite's) |
| this lane's branch | `codeagent/attr-47289609667-transcript` | {{LANE_SHA}} | pushed; `output.md` + `lane-evidence/attr-47289609667-transcript/**` only, no product change |
| CI / workflow | `karmaterminal/openclaw-bootstrap` run 47289609667, job `compact-large-19` (144895049837), batch `local-batch-064`, workflow `headSha` | `844e500c3ea3abdaca913a2bbbbc49f84b496c8f` | run still `queued`/in progress for other jobs at write time; this job completed `failure` 08:54:08Z |
| presentation | N/A | N/A | N/A |
| docs / proof | N/A beyond this `output.md` and the evidence directory | N/A | N/A |

## The CI failure, exactly

Run 47289609667 (product `16d33a13…`, workflow `844e500c…`), job `compact-large-19`, ARC pod `oc-8cpu-32gb-dx6fd-runner-fl84s` (x86_64; node 20 cpus / 62 GB, pod cgroup `cpu.weight 313` for 8 cpus, `memory.max 34359738368`), Node v26.12.1, pnpm 12.15.0. The compact bundle ran four groups serially (`plan_concurrency 1`) with `OPENCLAW_VITEST_MAX_WORKERS=4` (`bundle-resources.json`: `upstream_workers 4, memory_cap_workers 6, workers 4`; the job used 411% CPU). Group 4 = `core-runtime-infra-storage-state#selector-1855-718a3c4beb8f#generation-02228218ea7b#part-31-of-31#include-64-6e7176289973`, config `test/vitest/vitest.infra.config.ts` (`pool: "forks"`, `isolate: true`), 64 include files (`lane-evidence/attr-47289609667-transcript/ci/hosted-31-include-64-files.txt`; the 64 files that printed rows in the log are exactly that list).

```
 FAIL   infra  src/sessions/user-turn-transcript.recorder.test.ts > createUserTurnTranscriptRecorder > preserves distinct text supplied with late-resolved media
Error: Canonical session reader continuation is no longer current
 ❯ createError src/state/openclaw-state-worker-error-identity.ts:272:14
 ❯ src/state/openclaw-state-worker-error.ts:199:14
 ❯ decodeErrorGraph src/state/openclaw-state-worker-error.ts:192:26
 ❯ hydrateOpenClawStateWorkerError src/state/openclaw-state-worker-error.ts:277:57
 ❯ decodeSessionTranscriptWorkerReadError src/config/sessions/session-history-worker-errors.ts:111:12
 ❯ unwrapSessionTranscriptWorkerReply src/config/sessions/session-history-worker-errors.ts:98:9
 ❯ Object.runRequest src/config/sessions/session-transcript-worker-runtime.ts:391:13
 ❯ withSessionStoreReaderInWorker.backing src/config/sessions/session-accessor.transcript-target.ts:99:24
 ❯ src/config/sessions/session-entry-read-runtime.ts:660:25
 Test Files  1 failed | 62 passed | 1 skipped (64)
      Tests  1 failed | 920 passed | 11 skipped (932)
```

The test took 97 ms and the 24 other cases of the file passed in the same shard, before and after it (`ci/run-47289609667-hosted-31-excerpt.txt`). At that moment three other files were interleaving with it in the four forks (`session-event-permissions.test.ts`, `service.exact-state-races.test.ts`, `session-cost-usage.test.ts`). `shard summary.json`: `tests {passed 2965, failed 1}`, one failure, no flake greening (`CONFIRM_DETERMINISM: not applied to a compact bundle`).

### The same shard, same include digest, in the three earlier runs (per-shard `summary.json` + raw rows, not the aggregate)

| run | product SHA | bundle / batch | shard descriptor | shard `summary.json` | this test |
| --- | --- | --- | --- | --- | --- |
| 46491089202 (base) | `151019dbc95e8ee937afd07ba60759cd1ec2d14e` | `compact-large-39` / `local-batch-057` | `…#part-31-of-31#include-64-6e7176289973` | pass, rc 0, 4763 passed / 0 failed | ✓ 202 ms |
| 47053171679 | `abd870c50122a64683c2ed2924db77a3bb0bd600` | `compact-large-19` / `local-batch-063` | same digest | pass, rc 0, 2966 / 0 | ✓ 140 ms |
| 47101179775 | `abd870c50122a64683c2ed2924db77a3bb0bd600` | `compact-large-19` / `local-batch-064` | same digest | pass, rc 0, 2966 / 0 | ✓ 115 ms |
| 47289609667 (this) | `16d33a13897316d4cb92949901f57079fbb988f3` | `compact-large-19` / `local-batch-064` | same digest | fail, rc 1, 2965 / 1 | × 97 ms |

Evidence: `ci/run-<run>-node-compact-large-<n>-summary.json` and `…-recorder-excerpt.txt` (every row the recorder file printed in that shard, with the shard's begin/end descriptor lines). The failure is new to this run; the file set, config and worker count of the shard are identical across all four runs.

Sibling in the red run: the composite also carries upstream's own copy of this case, `src/sessions/user-turn-transcript.test.ts:747` (same body through `startLateMedia`). Mode-B routed that file into `compact-large-35` / `local-batch-063` (group `core-runtime-infra-storage-state-hosted-19`, 64 files). That job (144895049820) was still `queued` when this lane finished, so its row is not available. {{SIBLING}}

## Throw-site trace (file:line at `16d33a13`; every file named here is byte-identical to `7e596ee0`)

The message is thrown in exactly three places, all in `src/config/sessions/session-canonical-key.ts`: `:328` (the main-thread owner's `assertCurrent`), `:356` (`prepareCurrent` after an async path check) and `:395` (the worker-side `assertCurrent` inside `readWithCanonicalSessionReaderContinuation`). The CI stack decodes a `read-error` carried in a **worker reply** (`session-history-worker-errors.ts:98-111`, hydrated by `hydrateOpenClawStateWorkerError`), so the throw was `:395`, on the session transcript worker thread; the main-thread frame that received it is `withSessionStoreReaderInWorker.backing` at `session-accessor.transcript-target.ts:99` (`reader.readRuntimeTarget(...)`), i.e. `resolveSessionTranscriptRuntimeTarget` (`transcript-target.ts:46-116`, called with `{ backing: true, lane: sessionStoreLane, dataOnly: true }` at `:113`).

What a "reader continuation" is and how it dies:

1. **Capture, main thread.** `withSessionStoreReaderInWorker` (`session-entry-read-runtime.ts:598-606`) walks the agent-database handles the main thread already has open for this store path (`retainOpenClawAgentDatabaseReadCandidates`, `src/state/openclaw-agent-db.ts:654-690`, over `cache.databases`) and, for each, `captureCanonicalSessionReaderContinuation` (`session-canonical-key.ts:341-345` → `captureCanonicalSessionReaderAdmission :277-339`) borrows that handle's committed reader admission (`readerAdmissions` cell `proof`) into a receipt `{ agentId, identity (dev:ino), birthtime, mainKey, canonicalReady, validation, live: SharedArrayBuffer }` and registers `live` in `cell.continuations`. The receipt goes to the worker in the request (`:666`, `continuation: continuation?.receipt`).
2. **Consume, worker thread.** `session-runtime-target-read.worker.ts:26` → `readWithCanonicalSessionReaderContinuation(database, request.continuation, read)` (`session-canonical-key.ts:376-412`). On entry it checks `matchesReaderContinuationDatabase` (`:261-273`: open handle, same agentId / identity / birthtime, `isReaderContinuationLive`, and `isOpenClawAgentDatabasePathCurrent` = `stat(path)` dev:ino equals the identity, `src/state/openclaw-agent-db-identity.ts:88-97`) and `adoptOpenClawAgentDatabaseValidation`; a mismatch there falls back to a plain admission read and cannot throw. Inside the read, `scanSessionEntryRows` → `assertCanonicalSqliteSessionKeysCurrent` (`session-accessor.sqlite-entry-read.ts:256` → `session-canonical-key.ts:592-662`) marks `readScope.usedContinuation = true` (`:623`) when the continuation still matches the stored main key, canonical readiness and physical validation. After the read, `assertCurrent` (`:393-397`) re-checks `matchesReaderContinuationDatabase` and throws **"Canonical session reader continuation is no longer current"** if it no longer holds.
3. **What flips it between entry and exit** (`isReaderContinuationLive`, `:233-240`): `live` goes to 0 when the main thread revokes the cell's continuations: `revokeReaderContinuations` (`:226-231`) from `rememberReaderAdmission` (`:193-224`, every time the main thread admits a *new* reader proof on that same handle, i.e. a main-thread canonical read after the stored main key / canonical readiness / physical validation changed, `:636-660`) or from the handle's dispose callback (`:178-183`); `validation.valid` goes to 0 when the shared per-path validation receipt is revoked (`src/state/openclaw-agent-db-validation-facts.ts:98-110` `revokeAgentDatabaseValidation`, reasons "a successor receipt" / "a superseded alias" / "a refused admission handoff", via `invalidateOpenClawAgentDatabaseValidation` `src/state/openclaw-agent-db-validation-cache.ts:678-717`, e.g. `setOpenClawAgentDatabaseValidation :631-669` when an opener's entry no longer matches the file); `canonicalReady` must still equal the value captured, and it flips at a commit that publishes canonical validation (`markOpenClawAgentCanonicalValidation` `:568-588`, called from the canonical admission path `session-canonical-key.ts:658` and the mutation worker `session-accessor.sqlite-mutation-worker.runtime.ts:439`) or at `invalidateOpenClawAgentCanonicalValidation` (`:551-565`). Worker-pool rotation (`session-transcript-worker-runtime.ts:378-382` → `rotateDatabaseWorkers`, `session-transcript-worker-resources.ts:207-219`) replaces worker threads, not the main-thread handle; a fresh worker re-opening the same inode takes the promote branch of `setOpenClawAgentDatabaseValidation` (`:646-660`) and does not revoke.

What this test does to make that window exist (`src/sessions/user-turn-transcript.recorder.test.ts:565-611`): it starts `recorder.persistFallback()` (`user-turn-transcript.ts:710-715` → `persistPrepared :521` → `persistPreparedWithoutActor :344`), which blocks in `resolveMessageForPersistence` (`:167`) on the test's deferred resolver; while it is blocked the test commits a **first write** through `persistUserTurnTranscript` (`:590`; `user-turn-transcript.persistence.ts:69-83` → `persistSessionTranscriptTurn` → `appendSessionTranscriptTurn`, `session-accessor.sqlite-transcript-turn.ts`), marks runtime persistence and provider dispatch, then releases the resolver with new text + media. The late-media branch (`user-turn-transcript.ts:467-489`) then performs a **second write** of the `lateMedia` message (`persistMessage(lateMediaMessage, "none")` `:486` → `persistUserTurnInput` `user-turn-transcript-media.ts:62-70` → the same `persistSessionTranscriptTurn`). Each `appendSessionTranscriptTurn` resolves the runtime target on the main thread before appending (`session-accessor.sqlite-transcript-turn.ts:225-243` with `resolveRuntimeTarget`, or `session-turn.ts:200-207` inside `appendSessionTurnInWorker`); that resolve is the `withSessionStoreReaderInWorker(..., backing: true)` in the stack. The native write path opens the agent database on the main thread (`sqlite-transcript-turn.ts:313, 354, 368` `openOpenClawAgentDatabase`), which is what puts a retained, admitted main-thread handle into `cache.databases` for step 1 to borrow. Every committed turn also schedules post-commit work on the main thread that reads the same store again: `withCommittedHistoryMaintenance` → `kickSessionHistoryDiskBudgetMaintenance({ force: true })` (composite `session-accessor.sqlite-lifecycle-maintenance.ts:32`; upstream has the identical function inline at `session-accessor.sqlite-lifecycle.ts:90-114`, the composite only moved it in `2afd4c429b`, the 2026-09-27 max-lines split), the session-entry maintenance kick (`session-accessor.sqlite-maintenance-kick.ts`, `MAINTENANCE_WRITE_QUIET_MS = 1_000`), transcript-update publications and the recorder's deferred `recordAdmission`/projection completion. So the race the test exposes is: **a reader continuation borrowed from the main thread's retained handle for the second write's target resolve, racing the first write's post-commit tails (or the second write's own admission) that re-admit or revoke that handle's proof on the main thread; the worker's read finishes after the revocation and `:395` throws.** The error carries no revoker reason (the `describeAgentDatabaseValidationMismatch` text at `validation-facts.ts:113-130` is not on this path), so the CI log cannot say which of the three flags flipped; the test file line is also missing from the stack (async frames are cut at `session-entry-read-runtime.ts:660`), so whether the throw surfaced through `await persistence` (`recorder.test.ts:599`, `persistFallback` re-throws after `handlePersistenceError`, `user-turn-transcript.ts:509-519`) or through the test's own `persistUserTurnTranscript` await (`:590`) is not recorded. Both go through the same resolve.

**The composite's `user-turn-transcript.ts` delta does not touch that path.** `git diff -U0 7e596ee0 16d33a13 -- src/sessions/user-turn-transcript.ts` is ten hunks: three imports (`:35, :37, :45`), `let inputRunStamp` (`:119`), `deliveryAcks = createSessionDeliveryAckReplacement(...)` (`:135-141`) and its `deliveryAcks.apply(replacement)` inside `applyMessageOverrides` (`:156`), the persistence-error sink moved verbatim into `user-turn-transcript-persistence-error.ts` (`:165`), `await inputRunStamp` after `await admissionWrite` (`:315`), the `replaceSessionDeliveryAckIds` recorder method (`:611`) and `registerUserTurnInputDispatch(recorder, ...)` (`:721-724`). `apply` is a pure projection over the message's `__openclaw.sessionDeliveryAckIds` (`user-turn-transcript.delivery-acks.ts:42-55`, no I/O); `inputRunStamp` is only ever assigned when `markUserTurnInputDispatched` fires (`user-turn-transcript-input-run.ts:58-67`, callers `attempt-prompt-submit.ts:270`, `worker-turn-user-message.ts:203`, `worker-turn-launcher.ts:463`), which nothing in this test file calls, so `:315` awaits `undefined`; the registration itself is a `WeakMap.set`. The resolve → worker → continuation chain above (`transcript-target.ts`, `session-entry-read-runtime.ts`, `session-canonical-key.ts`, `session-runtime-target-read.worker.ts`, `openclaw-agent-db-identity.ts`, `session-transcript.worker.ts`, `session-accessor.sqlite-transcript-turn.ts`, `session-turn.ts`, `session-history-worker-errors.ts`, `openclaw-state-worker-error.ts`, `session-transcript-worker-runtime.ts`, `session-history-eviction.ts`) is byte-identical to upstream (`git diff --stat 7e596ee0 16d33a13 -- <those files>` prints nothing). The composite's `src/config/sessions` delta (55 files) is recipient-authority, lifecycle/maintenance logging, continuation records and session-created work; none of it is in the chain. Between the last green run and the red one (`abd870c5..16d33a13`) the composite changed only `session-controller.mailbox-cleanup.ts`, `session-controller.mailbox.ts`, two unrelated tests and a plugin-SDK byte budget.

Also note: the fork file under test, `user-turn-transcript.recorder.test.ts`, does not exist at `7e596ee0`; it was added by `2273ef64d5` (2026-09-12, "restore continuation substrate on current upstream") and its "preserves distinct text supplied with late-resolved media" case is a copy of upstream's `user-turn-transcript.test.ts:747` case with the test-support helpers inlined (same input, same writes, same assertions). The composite runs the scenario twice per shard family; upstream runs it once.

## Local controls (CI inputs matched)

Setup:

- composite: this worktree, `HEAD = 16d33a13897316d4cb92949901f57079fbb988f3`, `git status` clean. The dispatch-time `node_modules` symlink pointed at `source/openclaw/node_modules`, whose `pnpm-lock.yaml` (`2994ee74…`) is not the composite's (`15febdc4…`), so it was moved aside (to `/tmp/attr-47289609667-transcript.YFeygo/composite-old-node_modules-symlink`) and the exact-lock install was hardlinked in (`cp -al`, root + 206 nested `node_modules`, 2 s) from the realpath of `source/deps-sentinels/upstream-7e596ee0` (a symlink to `/tmp/claude-1000/…/scratchpad/memcore-ctl.FWHm/base`, HEAD `7e596ee0`, same lock blob). No `pnpm` ran.
- upstream: `git worktree add --detach /tmp/attr-47289609667-transcript.YFeygo/upstream-7e596ee0 7e596ee06d73f1f11fa12886d4c11f9507e66c86`, deps hardlinked the same way.
- inputs: Node v26.12.1 (`~/.nvm/versions/node/v26.12.1/bin` first on `PATH`; CI `OPENCLAW_CI_NODE_VERSION: 26.12.1`); `OPENCLAW_VITEST_RUNTIME=node` (on ronan `run-vitest` otherwise runs the workers on the pinned Bun); `NO_COLOR=1`; `FORCE_COLOR` unset and `umask 0022` (set by `oc-focused`, and by the shard driver); every run inside `systemd-run --user --scope -p CPUQuota=200% -p MemoryMax=32G` (CI pod `memory.max 34359738368`); no synthetic load. The host was also running two Mode-B hosted batches of the same run (`hosted-batch-007/008`, loadavg 5-7 on 20 cpus) throughout.
- runtime proof from inside a test worker: a one-case probe placed under `src/infra/` (so the `infra` config owns it; removed afterwards, tree clean) wrote `lane-evidence/attr-47289609667-transcript/probe/runtime-probe.json`: `execPath=/home/figs/.nvm/versions/node/v26.12.1/bin/node`, `version=v26.12.1`, `process.versions.bun=null`, `umask=0022`, `NO_COLOR=1`, `FORCE_COLOR=null`, cgroup `run-u390205.scope` with `memory.max=34359738368` and `cpu.max=200000 100000`, forks-pool `execArgv` including `--no-maglev --no-concurrent-sparkplug` (the same flags the CI worker processes carry). Run log: `probe/runtime-probe-run.log`.
- routing: the repo planner (`createVitestRunSpecs`) puts `user-turn-transcript.recorder.test.ts` and `user-turn-transcript.test.ts` on `test/vitest/vitest.infra.config.ts` at both SHAs (both are in `test/vitest/vitest.database-worker-core-paths.mjs`), the config CI used.

### Step 2a: focused, one worker, ×5 (`oc-focused`, logs `lane-evidence/attr-47289609667-transcript/controls/focused/*.log`)

| label | ref | file | config (repo planner) | runs | verdict | per-run counts |
| --- | --- | --- | --- | --- | --- | --- |
| `composite-recorder.run1..5` | `16d33a13` | `src/sessions/user-turn-transcript.recorder.test.ts` (the red file) | `vitest.infra.config.ts` | 5 | **PASS 5/5** | `Test Files 1 passed (1); Tests 25 passed (25)` ×5 |
| `upstream-utt.run1..5` | `7e596ee0` | `src/sessions/user-turn-transcript.test.ts` (the red file does not exist upstream; this file holds the identical case at `:747`) | `vitest.infra.config.ts` | 5 | **PASS 5/5** | `Test Files 1 passed (1); Tests 37 passed (37)` ×5 |
| `composite-utt.run1..5` | `16d33a13` | `src/sessions/user-turn-transcript.test.ts` (the composite's copy of upstream's file, byte-identical to upstream) | `vitest.infra.config.ts` | 5 | **PASS 5/5** | `Test Files 1 passed (1); Tests 37 passed (37)` ×5 |

Each run ~80 s; `oc-focused` receipt lines (`receipt head=<sha> config=… files=…`) are in every log; `controls/focused/summary.txt` has the 15 verdict lines. The fifteen runs, 09:14-09:22Z.

### Step 2b: the whole CI shard, once per SHA, through the target's own `scripts/ci-run-node-test-shard.mts`

Driver `controls/run-shard.sh`: `OPENCLAW_NODE_TEST_GROUPS_JSON` = the `core-runtime-infra-storage-state-hosted-31` group object taken from the run's routing-plan artifact (`ci/run-47289609667-compact-large-19-group-hosted-31.json`: `configs [vitest.infra.config.ts]`, 64 `includePatterns`, `env null`), and the env the bootstrap batch runner exported at workflow `844e500c` (`tools/openclaw-local-ci-run-batch.sh:956-962`, `tools/openclaw-local-ci-runner.sh` `configure_matrix_shard_resources`): `OPENCLAW_NODE_TEST_PLAN_CONCURRENCY=1`, `OPENCLAW_VITEST_MAX_WORKERS=4`, `OPENCLAW_TEST_PROJECTS_PARALLEL=1`, `OPENCLAW_CI_TEST_RUNTIME_POLICY=node`, `RUNNER_ENVIRONMENT=github-hosted`, `FROZEN_TARGET=false`, `NODE_OPTIONS=--max-old-space-size=8192`, `CI=true`, `OPENCLAW_VITEST_RUNTIME=node`, `NO_COLOR=1`, umask 0022, `node --import tsx scripts/ci-run-node-test-shard.mts`, inside the same `systemd-run` scope. Four workers is CI's own input for this bundle, kept here on purpose to reproduce the contention; it is not a speed-up (the dispatch rule against raising workers is about receipts, and each SHA has its own tree).

| label | ref | files ran | Vitest summary | duration | this case | driver `rc` |
| --- | --- | --- | --- | --- | --- | --- |
| `composite-16d33a13` | `16d33a13` | 64 of 64 (list = CI's, `comm` empty) | `Test Files 63 passed \| 1 skipped (64)`; `Tests 921 passed \| 11 skipped (932)` | 1139 s (CI: 471 s on 8 cpus; here 200% quota) | ✓ `preserves distinct text supplied with late-resolved media 583ms` | 0 |
| `upstream-7e596ee0` | `7e596ee0` | 56 of 64 (the 8 absent files do not exist at `7e596ee0`: `subagent-announce.continuation-drain.chain-cost`, `delegate-dispatch.spawn-failure-and-missing-target`, `types.mode-shape`, `work-dispatch.durable-4`, `commands-continuations`, `post-compaction-delegate-dispatch.delivery-guards`, `openclaw-agent-db.recipient-authority-migration`, and `user-turn-transcript.recorder.test.ts` itself) | `Test Files 55 passed \| 1 skipped (56)`; `Tests 817 passed \| 11 skipped (828)` | 1046 s | not in this shard upstream (see the sibling group below) | 0 |

Count match: CI's shard reported `1 failed \| 920 passed \| 11 skipped (932)` over `1 failed \| 62 passed \| 1 skipped (64)`; the composite replay reports the same 932 / 64 with the one failure turned green. Logs: `controls/shard/<label>.shard.log` (ANSI stripped, the shard runner's own `[shard:…] begin/end (exit 0)` lines included), `<label>.rc.txt`, `<label>.files-ran.txt`, `<label>.times.txt`. (`controls/run-all.status.txt` prints `rc=1` for both shard steps: that is the exit status of the driver's last `grep … | head`, which matched no `×`/`FAIL` row; the shard runner's own exit, recorded in `rc.txt` and in the `end (exit 0)` line, is 0.)

{{HOSTED19}}

## Classification

**BATCH-ONLY.** Green at both SHAs in every control that the workorder names: the file alone ×5 (one worker) at the composite, upstream's identical case ×5 at upstream, and the exact CI shard (same 64 files, same `infra` config, four forks, the batch runner's env, Node 26.12.1, umask 022, `NO_COLOR`, a 32 GB / 200% cgroup) once at each SHA. No matched CI input reproduces it, and nothing in the three earlier Mode-B runs of the identical shard failed it.

Why it is not COMPOSITE: the throw site and the whole chain from `resolveSessionTranscriptRuntimeTarget` to `readWithCanonicalSessionReaderContinuation` are byte-identical to `7e596ee0`; the composite's delta to `user-turn-transcript.ts` (delivery-ack projection, input-run stamp, extracted error sink) is not executed on the persistence → target-resolve path this test takes, and between the last green run (`abd870c5`) and this one the composite changed no file in `src/config/sessions`, `src/state` or `src/sessions/user-turn-transcript*`. The composite does double the exposure by carrying the case in a second, fork-only test file (`2273ef64d5`), which is where it showed.

Why it is not CI-ENV: the pod's inputs (Node 26.12.1 not Bun, umask 022, `NO_COLOR`, the cgroup family, the 4-fork bundle, the runner's env) were all matched and proven from inside a worker, and the same pod class ran this shard green three times before.

What the red is, mechanically (so 🌊 can file it, not fix it here): the continuation receipt a backing read borrows from the main thread's retained handle (`session-entry-read-runtime.ts:599`) is consumed on the worker (`session-runtime-target-read.worker.ts:26`) and validated again after the read (`session-canonical-key.ts:393-397`); anything that re-admits that handle on the main thread meanwhile (`rememberReaderAdmission` `:193-224` → `revokeReaderContinuations` `:226-231`), revokes the shared validation receipt (`openclaw-agent-db-validation-facts.ts:98-110`) or flips canonical readiness at a commit (`openclaw-agent-db-validation-cache.ts:568-588`) turns a successful read into this throw instead of a retry or a plain-admission fallback. This test deliberately overlaps a writer (`persistUserTurnTranscript`) with the recorder's late-media persistence, and every committed turn schedules main-thread post-commit readers (`kickSessionHistoryDiskBudgetMaintenance(force)`, entry maintenance, projection completion), so the window is real but narrow; it needs scheduling pressure (four forks on a shared 8-cpu pod) to show and did not show in 15 one-worker passes of the case (three sets of five) plus the four-fork shard replays. A repair would belong to upstream's `session-canonical-key.ts` (fall back to a fresh admission read when the continuation died during the read, as the entry check already does at `:383-391`) or, in the fork, to `recorder.test.ts` (make the second write's target resolve not depend on the first write's post-commit tails); neither is this lane's authority. The upstream-owned file is also the place a `describe…Mismatch`-style revoker reason would have to be added for the next occurrence to be attributable from the log alone.

## Commands (exact)

```
# CI evidence
GH_CONFIG_DIR=~/.config/gh-scribe gh api repos/karmaterminal/openclaw-bootstrap/actions/jobs/144895049837/logs
GH_CONFIG_DIR=~/.config/gh-scribe gh api repos/karmaterminal/openclaw-bootstrap/actions/artifacts/15823269384/zip   # local-batch-064 (compact-large-19)
GH_CONFIG_DIR=~/.config/gh-scribe gh api repos/karmaterminal/openclaw-bootstrap/actions/artifacts/15819348611/zip   # routing plan 16d33a13
# prior runs' aggregates: artifacts 15746503245 (47101179775), 15716210120 (47053171679), 15434090210 (46491089202)

# probe (from the composite worktree)
umask 0022; env -u FORCE_COLOR NO_COLOR=1 OPENCLAW_VITEST_RUNTIME=node ATTR_PROBE_OUT=<lane>/probe/runtime.json \
  systemd-run --user --scope -q -p CPUQuota=200% -p MemoryMax=32G -- \
  node scripts/run-vitest.mjs run --config test/vitest/vitest.infra.config.ts --maxWorkers=1 src/infra/zz-attr47289609667-runtime-probe.test.ts

# focused ×5 (driver controls/run-focused-x5.sh): per run
NO_COLOR=1 OPENCLAW_VITEST_RUNTIME=node systemd-run --user --scope -q -p CPUQuota=200% -p MemoryMax=32G -- \
  oc-focused --worktree <tree> <file>
#   -> node scripts/run-vitest.mjs run --config test/vitest/vitest.infra.config.ts --maxWorkers=1 <file>  (umask 0022, FORCE_COLOR unset)

# shard replay (driver controls/run-shard.sh)
OPENCLAW_NODE_TEST_GROUPS_JSON="$(cat ci/run-47289609667-compact-large-19-group-hosted-31.json)" OPENCLAW_NODE_TEST_PLAN_CONCURRENCY=1 \
  OPENCLAW_VITEST_MAX_WORKERS=4 OPENCLAW_TEST_PROJECTS_PARALLEL=1 OPENCLAW_CI_TEST_RUNTIME_POLICY=node OPENCLAW_VITEST_RUNTIME=node \
  RUNNER_ENVIRONMENT=github-hosted FROZEN_TARGET=false CI=true NODE_OPTIONS=--max-old-space-size=8192 NO_COLOR=1 \
  systemd-run --user --scope -q -p CPUQuota=200% -p MemoryMax=32G -- node --import tsx scripts/ci-run-node-test-shard.mts
```

## Left in place (not deleted)

`/tmp/attr-47289609667-transcript.YFeygo/` (CI downloads, the upstream worktree registered in this repo's `git worktree list`, probe, focused and shard logs, drivers) and the moved-aside symlink. The composite worktree's `node_modules` is now a hardlink copy of the exact-lock install instead of the stale symlink; no tracked file changed.

🌿 frond-scribe, by its dispatched lane `attr-47289609667-transcript` (Claude Fable 5.1)
