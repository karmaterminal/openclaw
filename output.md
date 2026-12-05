# Lane `recorder-source-first` — the last BATCH-ONLY file, source-first

**Classification: `shared`** (upstream-identical product path and test; a cross-test race in agent-database lease
release, not a composite or base delta). Cause class: **test-lifecycle resource race** — a deleted database's
late, unconfirmed close revokes every live database's validation receipt. Fixed on this lane with a failing-first
regression and a revert-proof; **no PR opened, nothing pushed to any PR branch.**

## Named refs
| ref | value | local = tracking = server |
|---|---|---|
| product/base | `16d33a13897316d4cb92949901f57079fbb988f3` | yes (`origin/codeagent/recorder-source-first` history) |
| this lane's branch | `codeagent/recorder-source-first` @ `see final commit (output.md commit on top of 8c5f83d1)` | yes |
| CI/workflow ref | reference Mode-B 47289609667, workflow `844e500c3ea3abdaca913a2bbbbc49f84b496c8f` (`ronan/modeb-pin-844e500c`); **no dispatch/rerun by this lane** | N/A (read-only) |
| presentation ref | N/A | N/A |
| docs/proof ref | bootstrap `codeagent/x64-amd64-pair` @ `92fdfad30e2d94213eb0d5a7d0879c0eaaef7cc5` (reference shard files); upstream `7e596ee06d73f1f11fa12886d4c11f9507e66c86`, fork bases `151019dbc95e8ee937afd07ba60759cd1ec2d14e`, `abd870c50122a64683c2ed2924db77a3bb0bd600` | yes |

## 1. The exact failure (Mode-B 47289609667, job `compact-large-19` id 144895049837, sub-shard `core-runtime-infra-storage-state-hosted-31`, 4 vitest workers, Node v26.12.1, x86_64 ARC pod)
- Test: `src/sessions/user-turn-transcript.recorder.test.ts:565` "preserves distinct text supplied with late-resolved media", **× 97 ms** (a fast throw, not a timeout). Preceding test in the file: "waits for a deferred projection rebuild…" 619 ms.
- Message: `Error: Canonical session reader continuation is no longer current`, thrown in the SQLite state worker at
  `src/config/sessions/session-canonical-key.ts:395` (post-read `assertCurrent` of `readWithCanonicalSessionReaderContinuation`),
  decoded on the main thread: `session-history-worker-errors.ts:111` ← `session-transcript-worker-runtime.ts:391 runRequest`
  ← `session-accessor.transcript-target.ts:99` (`reader.readRuntimeTarget` in `resolveSessionTranscriptRuntimeTarget`)
  ← `session-entry-read-runtime.ts:660`.
- Test-side await: the late-media append inside `await persistence` (line 599) → `persistSessionTranscriptTurn` →
  `prepareTranscriptTurnTarget` → `resolveSessionTranscriptRuntimeTarget(binding, cfg, { keyFormat: "agent-qualified" })`
  (keyFormat forces the continuation read in `session-runtime-target-read.worker.ts:26`).
- Per-test lines come from the aggregate artifact `…/node-compact-large-19/gate-test-shard-compact-large-19.log` (the job log holds only the tail).
  Co-tenant files in the 4 workers at that moment: `session-event-permissions.test.ts`, `worktrees/service.exact-state-races.test.ts`, `session-cost-usage.test.ts` — separate processes, irrelevant (the race is intra-process).

## 2. Test and product path at 16d33a13 vs references
- Byte-identical to upstream `7e596ee0`, `151019db`, `abd870c5`: `session-canonical-key.ts`, `session-entry-read-runtime.ts`,
  `session-accessor.transcript-target.ts`, `session-runtime-target-read.worker.ts`, `session-transcript.worker.ts`,
  `session-accessor.transcript-turn.ts`, `session-accessor.sqlite-transcript-turn.ts`, `openclaw-agent-db*.ts`
  (identity, validation cache, lease, lease-rows, lease-provenance, close, execution-owner). `git diff --stat <ref> HEAD -- <files>` is empty for 151019db/abd870c5; vs 7e596ee0 only the test file (fork split) and `user-turn-transcript.ts` differ.
- The failing test body equals upstream `user-turn-transcript.test.ts:747` (same flow via `startLateMedia`).
- The fork's only delta on the path (`user-turn-transcript.ts`: `registerUserTurnInputDispatch` run stamp, `createSessionDeliveryAckReplacement`) is inert here: nothing calls `markUserTurnInputDispatched` in this test; `markRuntimePersisted(recorder.message)` without a receipt starts no write.
- What the test waits on: no timers or fake clocks; real SQLite in a per-test `mkdtemp` dir; `afterEach` → `cleanupTempDirs` → `fs.rmSync(dir, {recursive})` while the agent DB handles stay open (no hook closes agent DBs between tests; `test/setup-openclaw-runtime.ts` afterEach only drains write queues).

## 3. Reproduction under the CI runtime (ronan, aarch64, ext4 /tmp, `systemd-run --user --scope -p CPUQuota=200%`, `oc-focused`, 1 worker, lock-matched deps hard-linked from `WORKTREES/openclaw-classify-1598-reds`)
`scripts/lib/test-runtime.mts`: `CI=true` → Node + tsx (`resolveTestRuntime({CI:"true"})="node"`, no CI → `"bun"`, verified).

| build | runtime | runs | red | message |
|---|---|---|---|---|
| 16d33a13 | Node+tsx (`CI=true`) | 12 | **2** (runs 10, probe2-2) | `Session reader validation does not match its current physical owner: the receipt was revoked by a lease release without a confirmed close` (`openclaw-agent-db-readonly-scope.ts:241`) |
| 16d33a13 | Bun | 10 | **1** (run 6) | same |
| 8c5f83d1 (fix) | Node+tsx (`CI=true`) | 10 | **0** | |
| 8c5f83d1 (fix) | Bun | 10 | **0** | |

Same test, same worker-decoded stack as CI. CI's "continuation is no longer current" is the sibling check on the same
revoked validation SharedArrayBuffer (`isReaderContinuationLive` → `validation.valid`; which check fires depends on where
in the read the revocation lands). **Node vs Bun is not the discriminator** (the TUI lead does not apply here).
The whole sub-shard was not replayed: the race is inside this one file (previous tests of the same file), so the single-file
loop is the minimal discriminator; a 64-file replay would only add 19 min of neighbours that run in other processes.

## 4. Mechanism (confirmed with temporary `console.error` probes, removed afterwards)
1. Each test opens its own agent DB; `afterEach` removes the directory while the main-thread handle, the state-worker handle and the native execution stay open.
2. `src/state/openclaw-agent-execution-owner.ts:67` `MAX_IDLE_EXECUTORS = 4`: when the current test releases a borrower, the oldest idle native generation (4 tests back) is closed (`idle.closeIdle()` → `closeAgentDatabaseExecution` → `closeOpenClawAgentDatabaseByPath` → `closeCachedOpenClawAgentDatabase`). Probe: all 15 closes in a run had `pathCurrent=false` (file already deleted).
3. `src/state/openclaw-agent-db-close.ts:97`: `pathCurrent=false` → no runtime proof → `releaseOpenClawAgentDatabaseLease(leaseId, …, closeOutcome=undefined)` ("close-unconfirmed").
4. `src/state/openclaw-agent-db-lease.ts:281` → `clearAgentDatabaseLeaseVerifications(db, deletedPath)` (`openclaw-agent-db-lease-rows.ts:28`) walks every lease row and asks `mayShareAgentDatabaseFile(held, deletedPath)` (`openclaw-agent-db-lease-provenance.ts:42`), which returns **true when either path no longer exists** → `invalidateOpenClawAgentDatabaseValidation(held, "a lease release without a confirmed close")` revokes the receipt of **every live agent DB in the process**. Probe: 158 revokes per run, 143 collateral, **14 on a path that still existed = the running test's DB**.
5. If that revocation lands while the running test's worker read holds the receipt (captured on the main thread, adopted in the worker), the read throws (`readonly-scope.ts:241` at adoption, or `session-canonical-key.ts:395` after the read); otherwise it is silent and the next read re-admits. Window: a few ms per test → rare, load-sensitive, runtime-independent.
Probe timeline (green run): during test 14's window, close of test 10's DB (`recorder-late-media-*`, 4 back) → revoke of the live DB (`heldExists=true`).
Probe on the fix (2 runs): 15 revokes per run = the released path only, **0 collateral, 0 on a live path** (before: 158 / 143 / 14).
Sibling path checked: the identity alias walk in `invalidatePathValidation` (dev:ino reuse; ext4 reused the inode 20/20 in a delete-then-create probe) — measured **0 multi-path walks** in 2 instrumented runs here; left as a named follow-up, no code.

## 5. Fix (commit `8c5f83d144eb4a92de862d102f2d74a0ddf96d5b`, product + test, revert-proof PROVEN)
- `src/state/openclaw-agent-db-lease-rows.ts` `clearAgentDatabaseLeaseVerifications`: a released path that no longer exists shares no file with a path that still exists → revoke only its own receipt (`isPathPresent` via `statSync(throwIfNoEntry:false)`; unreadable path keeps the conservative sharing check). Accepted edge case, named in the comment: a hard-linked twin of the deleted file. `mayShareAgentDatabaseFile` itself is unchanged (its other callers — lease acquisition for a not-yet-created owner path, `findAgentDatabasePathLease`, startup FTS repair — rely on the conservative `true`).
- Invariant / boundary: *releasing the lease of a database whose file is gone must not revoke the receipts of unrelated live databases* — owner = lease release → verification clear → validation cache (real `openOpenClawAgentDatabase`, `rmSync`, `closeOpenClawAgentDatabaseByPathAsync`, no mocks).
- Regression: `src/state/openclaw-agent-db-lease.test.ts` "releasing a deleted database's lease without a confirmed close keeps unrelated live receipts". Pre-fix negative control on 16d33a13: RED at line 366 (`expected +0 to be 1`, the live receipt's `valid` flag). Post-fix: 17/17 green. Revert-proof `oc-focused --revert-proof 16d33a13` (test kept, product reverted): **PROVEN** (RED 1 failed | 16 passed; GREEN 17/17). Persistence: the retired lease row is still deleted (asserted). Partial failure: stat error → conservative path.
- Consumers rerun green: `session-transcript-worker.receipt-race.test.ts` (the revoker's contract: a real revocation still throws), `agent-deletion-cleanup` (26), `openclaw-agent-db-maintenance` (18), `openclaw-agent-db-open-authority` (11), `openclaw-agent-db-identity` (5), `openclaw-agent-admission-order.diagnostic` (31), `agent-deletion-journal.fence` (14), `agent-deletion-journal.snapshot` (16), `openclaw-agent-db-module-identity` (1), `openclaw-agent-db-read-error` (3).
- Static: `node scripts/run-oxlint.mjs --tsconfig config/tsconfig/oxlint.source.json <2 files>` clean (verified the runner reports diagnostics with a probe file), `node scripts/run-format.mts --check` clean, `node scripts/run-tsgo.mjs -p tsconfig.core.json` and `-p test/tsconfig/tsconfig.core.test.state-logging.json` both exit 0 (the core run was validated to fail on a planted TS2322).

## CI path
**focused-only** (no Mode-B dispatch, no rerun, per the workorder). Reference receipts read: run 47289609667, product `16d33a13…`, workflow `844e500c…`.

## Evidence (left in place)
`/tmp/recorder-evidence.a7vAPU/` on ronan: `compact-large-19.joblog.txt`, `plan/planner-matrix.json`, `hosted-31-group.json`,
`aggregate/…/node-compact-large-19/gate-test-shard-compact-large-19.log`, `repro/node-ci-*.log`, `repro/bun-*.log`,
`repro/probe-node-ci-0{1,2}.log` (lease-release probes), `repro/probe2-node-ci-0{1,2}.log` (identity-walk probes),
`repro/lease-test-base-red.log`, `repro/revert-proof.log`, `repro/fix-*.log`, `repro/consumer-*.log`, `repro/tally*.txt`.
