# Lane `recorder-source-first` — WIP (source-first cause hunt)

Base: `16d33a13897316d4cb92949901f57079fbb988f3`. Lane branch: `codeagent/recorder-source-first`.
Reference red: Mode-B 47289609667 (workflow `844e500c3ea3abdaca913a2bbbbc49f84b496c8f`), job `compact-large-19`
(id 144895049837), sub-shard `core-runtime-infra-storage-state-hosted-31`, 4 vitest workers, Node v26.12.1.

## Exact failure (CI)
`src/sessions/user-turn-transcript.recorder.test.ts:565` "preserves distinct text supplied with late-resolved media", 97 ms, ×.
`Error: Canonical session reader continuation is no longer current` thrown inside the state worker
(`src/config/sessions/session-canonical-key.ts:395`, post-read `assertCurrent` in `readWithCanonicalSessionReaderContinuation`),
decoded on the main thread through `session-history-worker-errors.ts:111` ← `session-transcript-worker-runtime.ts:391 runRequest`
← `session-accessor.transcript-target.ts:99` (`reader.readRuntimeTarget`, `resolveSessionTranscriptRuntimeTarget`)
← `session-entry-read-runtime.ts:660`. Test-side await: the late-media append inside `await persistence` (line 599):
`persistSessionTranscriptTurn` → `prepareTranscriptTurnTarget` → `resolveSessionTranscriptRuntimeTarget(..., {keyFormat:"agent-qualified"})`.

## Byte identity
Involved product files (`session-canonical-key.ts`, `session-entry-read-runtime.ts`, `session-accessor.transcript-target.ts`,
`session-runtime-target-read.worker.ts`, `openclaw-agent-db-*.ts`, `session-transcript.worker.ts`, ...) are byte-identical to
upstream `7e596ee0`, `151019db` and `abd870c5`. The test body equals upstream `user-turn-transcript.test.ts:747` (same flow via
`startLateMedia`). The fork's only delta on the path, `user-turn-transcript.ts` (`registerUserTurnInputDispatch` stamp), is inert
here: nothing calls `markUserTurnInputDispatched` in this test.

## Local reproduction at 16d33a13 (ronan, aarch64, `systemd-run --user --scope -p CPUQuota=200%`, oc-focused, 1 worker)
| runtime | runs | red |
|---|---|---|
| Node + tsx (`CI=true`) | 10 | 1 (run 10) |
| Bun (no `CI`) | 10 | 1 (run 6) |

Both reds: same test, same worker-decoded stack, message
`Session reader validation does not match its current physical owner: the receipt was revoked by a lease release without a confirmed close`
(`src/state/openclaw-agent-db-readonly-scope.ts:241`). CI's message is the sibling check on the same revoked validation
SharedArrayBuffer (`isReaderContinuationLive` → `validation.valid`). Node-vs-Bun is therefore NOT the discriminator.

## Mechanism (under confirmation with instrumentation)
`releaseOpenClawAgentDatabaseLease(leaseId, opts, closeOutcome=undefined)` (`openclaw-agent-db-close.ts:97`: a cached agent DB
closed after its file is gone → `pathCurrent=false` → no confirmed close) → `clearAgentDatabaseLeaseVerifications(db, releasedPath)`
(`openclaw-agent-db-lease-rows.ts:28`) iterates every lease row path and calls `mayShareAgentDatabaseFile(held, releasedPath)`
(`openclaw-agent-db-lease-provenance.ts:35`), which returns **true whenever either path no longer exists** → it invalidates the
validation receipt of every live agent DB in the process ("a lease release without a confirmed close"). The previous test's temp dir
is `rmSync`'d by `afterEach` while its agent DB handles stay open (no hook closes agent DBs between tests); its late close lands during
the next test. If it lands while a worker read holds the receipt → red; otherwise silent (next read re-admits).
