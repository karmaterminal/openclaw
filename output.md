# output.md — lane `shared-state-reopen-trace`

Name the composite caller(s) behind the extra shared-state store opens that partner the upstream schema-lease race in
`src/gateway/server.sessions.agent-model-catalog.test.ts` › "prepares session lifecycle selection for agent-choice"
(`StateDatabaseMaintenanceScopeError`, Mode-B 47623134575 @ 906c2387). Source, GitNexus, logs and local focused tests only. No
product-code change on any branch: probes lived in throwaway worktrees under `/tmp/ssrt-wt.kMRWIc/`. Their patches and every
receipt are banked under `lane-evidence/shared-state-reopen-trace/`. No dispatch, rerun, merge or deploy. `src/skills/**` untouched.
Refs and byte identity: `lane-evidence/shared-state-reopen-trace/REFS.md`.

## Verdict

| question | answer |
| --- | --- |
| named caller | **The subagent session cleanup's deferred retry**: `scheduleDeferredCleanupRetry`, `src/agents/subagents/registry/subagent-session-cleanup.ts:70-90` @ 16d33a13. It is armed by the delete-failure branch at `:278-293` (`deleteFailureRetries` default 3, `:37`, `:281-282`, `:288`). Each firing reruns `deleteSubagentSessionForCleanup` (`:79-81`) → `runCleanupContinuationGuards` (`:178`) → `hasLiveContinuationCustody` (`:133`; `src/auto-reply/continuation/work-store.ts:806-807`) → custody `listContinuationRecords` → `execute` → `ensureReady` → `readBootFactsAndInstall` (`src/auto-reply/continuation/custody/custody-store.ts:488 → :180 → :148 → :126 → :185`) → `runOpenClawStateWorkerOperation`. The custody context is captured from the **ambient** env, so the read opens whatever state DB is current when the timer fires. |
| introducing fork commits | retry + delete-failure retries: `2273ef64d5` (2026-09-12, "feat: restore continuation substrate on current upstream") and `3203237bd7` (2026-09-14, "fix: close continuation CI residuals", adds `DEFAULT_SESSION_CLEANUP_DELETE_FAILURE_RETRIES = 3`). Guards moved outside the async work scope, and a failed guard also retries: `3463850e9d` (2026-10-06, "fix(subagents): session cleanup guards survive a closing Gateway"; landed via `993d42c212` / `569f744be8`, the #129388 final pin). All on the continuation line (openclaw/openclaw#129388), carried into 16d33a13 and 906c2387 byte-identical (`d1207a0d`). |
| upstream equivalent (7e596ee0, `75a495ed`) | `deleteSubagentSessionForCleanup` (`:30`) has no guards and no retry: a failed delete calls `onError` and returns `"failed"` once (`:128-133`). There is no timer, no state-DB read, and nothing outlives the call. |
| what arms it in the batch | upstream's own test `src/gateway/server.agent-execution-shutdown.test.ts` (byte-identical at all three SHAs, `652dee82`), `:247` `await expect(cleanup()).resolves.toBe("failed")` **after its Gateway closed**, once per mode (stop/restart/graceful). The cleanup is bound to that Gateway, and its `context.trackExecution` (`connectionWork.track`, `src/gateway/server-request-context.ts:285`) rejects with `AsyncWorkScopeClosedError` (`src/shared/async-work-scope.ts:96`). On the fork that arms 3 retries per mode, 5 s apart. Every retry fails the same way (`AsyncWorkScopeClosedError`, retries 3→2→1→0, `runs/shutdown/…cleanup-events.jsonl`). The test passes either way; nothing clears the timers. |
| reproduction | deterministic gate (V2): **red 4/4 at 16d33a13, 3/3 at 906c2387, green 4/4 at 7e596ee0**. Suppressing only the retry: **green 3/3 at 16d33a13 and 3/3 at 906c2387**. Natural traced batch: red 1/3 at 16d33a13 with CI's exact six frames, 0/3 at 7e596ee0. V1, the batch with natural arming plus the gate: see §3.3. |
| production risk | The error is **unreachable in a live Gateway process**. The Gateway's process owner (role `gateway`) is registered, a cold open's schema lease attaches to it without changing its role (`src/infra/gateway-state-owner.ts:280-287`, `:352-355`), and ordinary access returns before the maintenance assertion (`:693-705`). The throw needs a process with **no** process owner for that state root: test harnesses that call handlers directly, as this file does, and offline maintenance/CLI processes. There, a cold open installs a `schema`-kind owner with role `sqlite-maintenance` (`:288-291`, `:359-369`; `gateway-state-owner-record.ts:163`). In production the retry costs futile work: 3 custody-guard reads + 3 failed dispatches per Gateway-bound cleanup whose Gateway closed. |
| recommendation | **(a) narrow product fix** in the fork's continuation code: do not arm the delete-failure retry when a Gateway-bound cleanup failed because its Gateway's execution scope closed (`AsyncWorkScopeClosedError`). Every retry dispatches into the same closed scope, so none can succeed. Sketch, failing-first test, consumer runs and V1 proof in §4. No upstream issue for the schema-lease race (§4.3). |

## 1. Naming the caller

### 1.1 Probe and why earlier stacks stopped
The classification lane's owner-open stacks stopped at `openclaw-state-worker-store.ts:98` because the store's public entry runs its work through
`runPluginSharedStateWork` / `runWithCapturedWorkerContext` and the owner opens inside `runInDetachedAsyncContext`. V8's async stack
does not cross those boundaries. `probes/trace-probe.patch` (identical at 16d33a13, 906c2387 and 7e596ee0; sha256 `32cdd1a0…`) captures a
**synchronous** `Error().stack` (limit 200) at each public store entry (`runOpenClawStateWorkerOperation`, `executeOpenClawStateWorker`,
`createOpenClawStateWorkerLease`), tagged with the running vitest test and a process-unique id. It carries the id into the owner's cold
`open` (`owner-open`, `owner-opened`) and logs every cold-open schema lease (`acquireSchema`/`releaseSchema`) and refused grant.
Probe history: run 1 used a per-module id counter, so its entry↔open links collide across files; its per-file counts and entry
stacks are valid. Runs 2–3 use the fixed id. Run 3 also has the lease events.

### 1.2 Every extra owner open, attributed (CI's batch 1, 13 files, CLI/CI order unless noted)
| run | 16d33a13 owner opens | 7e596ee0 | extra opens, all attributed |
| --- | --- | --- | --- |
| 1 (CI order: shutdown → catalog adjacent) | 46 (shutdown 6, catalog 8) | 40 (3, 5) | custody reads from `runCleanupContinuationGuards` (entry stacks; links collide in this run) |
| 2 (catalog ran **first**) | 43 (shutdown 6, catalog 5) | 40 | 3 × `custody-store readBootFactsAndInstall ← … ← runCleanupContinuationGuards ← deleteSubagentSessionForCleanup ← server.agent-execution-shutdown.test.ts` (the test's own calls) |
| 3 (shutdown → catalog adjacent) | 45 (shutdown 6, catalog 7) | 40 | the same 3 in the shutdown file, plus in the catalog file 6 custody opens from `runCleanupContinuationGuards ← deleteSubagentSessionForCleanup` with **no test frame above** (the detached retry). They replace 4 of the file's own placement-read opens (the case's own read then joins the retry's open) and add 2 |

`scripts/sig.py` over runs 2–3: the **only** owner-open signatures that differ between the SHAs are these custody reads. The catalog
file's extra opens appear only when the shutdown file runs just before it (runs 1 and 3, and CI's order). They vanish when the catalog runs first
(run 2), which is why the classification lane saw them as "files 6–9 re-open once more".
Second fork reader, minor: the session-maintenance preserve provider (`subagent-registry-maintenance.ts:58-61`, #1544) calls
`listPendingContinuationSessionDeliveryKeys` (existingOnly) on every maintenance pass. That is 72 store reads per batch at 16d33a13 vs 0 upstream, but
0 cold opens in the linked runs, because it reads while the store is already open. It is not the race partner.

### 1.3 Why the shutdown cleanup retries, and why the retries cannot succeed
`probes/trace-fork-cleanup-reason.patch` logs the delete-failure branch. Run alone, the shutdown file shows, for each mode:
`cleanup-delete-failed … deleteFailureRetries=3 bound=true AsyncWorkScopeClosedError: Async work scope is closed` → armed 2 → fired →
failed again (same error) → armed 1 → … → 0 (`runs/shutdown/shutdown-reason-16d33a13-01.cleanup-events.jsonl`). The bound context's
`trackExecution` is the retired Gateway's `connectionWork.track`, and a closed `AsyncWorkScope` rejects every `track` (`async-work-scope.ts:94-97`).
The retries outlive the test, the describe block and the file. `resetSubagentSessionCleanupForTests()` exists but this upstream test does not
call it.

## 2. Call path

### 2.1 16d33a13 / 906c2387 (byte-identical on this path)
1. `server.agent-execution-shutdown.test.ts:247` (previous file) → `deleteSubagentSessionForCleanup` (`subagent-session-cleanup.ts:165`) → guards
   `:178` (3 custody owner opens in that file; 0 upstream) → bound dispatch `:239` `context.trackExecution` → `AsyncWorkScopeClosedError` →
   catch `:278` → `scheduleDeferredCleanupRetry({...params, deleteFailureRetries: 2})` `:288` → `setTimeout(…, 5_000).unref()` `:74-90`.
2. 5 s later, now inside the catalog file: timer → `runWithGatewayDetachedWorkAdmission` (`:79`; admission is open with no Gateway,
   `src/process/gateway-work-admission.ts:502-525`) → `deleteSubagentSessionForCleanup` → `runCleanupContinuationGuards` `:133` →
   `hasLiveContinuationCustody` → custody `ensureReady` → `readBootFactsAndInstall` → `runOpenClawStateWorkerOperation` with the ambient context,
   which is the catalog file's `OPENCLAW_STATE_DIR` →
   owner `open` finds no entry (the file's `afterEach(closeOpenClawStateDatabaseForTest)` closed it) → cold broker open → schema-maintenance
   prepare → `acquireSchema` (`sqlite-worker-broker-reply.ts:212-218`) → `acquireStateDatabaseSchemaLease` (`gateway-state-owner.ts:274`) with no
   process owner → installs a `schema` owner, role `sqlite-maintenance`.
3. Case 6 (`createGatewaySession`, no Gateway owner in this harness) touches the same state DB inside that window →
   `assertStateDatabaseAccessAtOwnerPath` (`:693-705`) sees a local non-gateway owner → `assertMaintenance` (`:682-691`) → the job captured no
   lease or scope → `StateDatabaseMaintenanceScopeError` (`:689`). CI's frames continue `:703 ← :557 ← heartbeat :623 ← sqlite-worker-broker-reply.ts:191 ←
   sqlite-worker-operation-admission.ts:439` (the worker grant). My natural red (traced run 1) has exactly those frames.
4. The retry's delete fails again (`AsyncWorkScopeClosedError`) and re-arms with 1, then 0. That is two more chances to land in a later case.

### 2.2 7e596ee0
Step 1 ends at upstream `subagent-session-cleanup.ts:128-133`: `AsyncWorkScopeClosedError` → `onError` → `"failed"`. No guard reads (the
shutdown file opens the store 3 times fewer), no timer, so step 2 never happens and the catalog file sees only its own 5 opens. The race
mechanism in step 3 is upstream code and byte-identical. Upstream simply has no detached cold open to put inside case 6's window.

## 3. Controlled reproduction

### 3.1 Design (`probes/repro-probe-fork.patch` = 16d33a13 and 906c2387, sha256 `dbbf9d46…`; `probes/repro-probe-upstream.patch` = 7e596ee0)
- Product-side, identical at all SHAs: `acquireSchema` publishes the DB path to an optional test hook and logs lease events. One-shot slow
  open (after the classification lane's): when a gate armed it, the cold open of a `…/state/openclaw.sqlite` delays its grant
  `RACE_SLOW_OPEN_MS` while holding its schema lease.
- Fork-only, `probes/repro-fork-retry-only.patch`: logs `cleanup-retry-armed/fired`. `SSRT_SUPPRESS=retry` drops **only** the deferred re-entry. This
  is a probe, not a fix.
- Test-side, identical at all SHAs (`probes/repro-test-arm-gate-only.patch`): **arm** (V2 only, `SSRT_ARM=1`). In case 1, make the same call
  the shutdown finalizer makes after close: `deleteSubagentSessionForCleanup` whose delete cannot be dispatched. The product decides
  what follows. **Gate** (`SSRT_GATE_MS=20000`): before case 6's own work, wait for a cold open of this file's state DB that case 6 did not start,
  hold it (one-shot slow open, 1500 ms), then run case 6 unchanged. With no detached cold open the gate times out and case 6 runs as shipped.
- Direction: case 6 is the victim, as in CI (the error is reported in case 6) and in my natural red. The reverse direction (case 6 holds the lease,
  the retry is refused) cannot red the test: the refusal lands in detached work. That is the classification lane's "refused, test=None, file green".

### 3.2 V2: catalog file alone (order-free), `RACE_SLOW_OPEN_MS=1500`, CI=true, 1 worker, CPUQuota 200 %
| SHA / variant | runs | case 6 | gate | retries armed / fired | owner opens |
| --- | --- | --- | --- | --- | --- |
| 16d33a13 | 4 | **red 4/4**, `StateDatabaseMaintenanceScopeError` | hit 4/4 | 3 / 3 each | 6–7 |
| 906c2387 | 3 | **red 3/3** | hit 3/3 | 3 / 3 each | 6–7 |
| 7e596ee0 | 4 | green 4/4 | timeout 4/4 | — (none exists) | 5 |
| 16d33a13 + `SSRT_SUPPRESS=retry` | 3 | **green 3/3** | timeout 3/3 | 0 (1 suppressed) | 5 |
| 906c2387 + `SSRT_SUPPRESS=retry` | 3 | **green 3/3** | timeout 3/3 | 0 (1 suppressed) | 5 |

Timeline of a red (`runs/v2/v2-repro-16d33a13-a-01.jsonl`): case 1 arms (retries 2) → fired +5.0 s (armed 1) → fired +10.7 s in case 3
(armed 0) → gate armed +15.2 s in case 6 → last retry fires +16.4 s → custody `ensureReady` owner-open → `acquireSchema` +16.88 s → gate
hit → case 6 refused. With the 1.5 s hold, the refusal is caught at the main-thread read pre-check (`openclaw-state-read-operation.ts:155`
→ `assertOpenClawStateDatabaseOpenAllowed` → `:526 → :557 → :703 → :689`). CI's red was caught at the worker grant. The assertion and the owner
state are the same, and only the access entry differs.

### 3.3 V1: CI's batch 1 with natural arming (no arm; the real shutdown file arms), gate on
_Filled in below once the runs finish._

### 3.4 Natural (no gate, no slow open) traced batch 1
| SHA | runs | red | notes |
| --- | --- | --- | --- |
| 16d33a13 | 3 | **1** (run 1: CI order; `1 failed \| 91 passed (92)`, CI's exact frames `:689 ← :703 ← :557 ← heartbeat :623 ← broker-reply :191 ← admission :439`) | in the red, case 6's first state-DB touch was refused while the retry's custody `ensureReady` held the cold-open lease (owner-open at case 6 start; case 6 never reached its own placement read) |
| 7e596ee0 | 3 | 0 | |

## 4. Recommendation: (a) narrow product fix
_Filled in below._

## Commands
_Filled in below._
