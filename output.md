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
| reproduction | deterministic gate (V2): **red 4/4 at 16d33a13, 3/3 at 906c2387, green 4/4 at 7e596ee0**. Suppressing only the retry: **green 3/3 at 16d33a13 and 3/3 at 906c2387**. Natural traced batch: red 1/3 at 16d33a13 with CI's exact six frames, 0/3 at 7e596ee0. V1b, CI's batch 1 where the real shutdown file arms the retries, plus the gate: **red at 16d33a13 and 906c2387** (the graceful-mode retry fires inside case 6), **green at 7e596ee0**, and **green at 16d33a13 + fix sketch** (0 retries armed) (§3.3). |
| production risk | The error is **unreachable in a live Gateway process**. The Gateway's process owner (role `gateway`) is registered, a cold open's schema lease attaches to it without changing its role (`src/infra/gateway-state-owner.ts:280-287`, `:352-355`), and ordinary access returns before the maintenance assertion (`:693-705`). The throw needs a process with **no** process owner for that state root: test harnesses that call handlers directly, as this file does, and offline maintenance/CLI processes. There, a cold open installs a `schema`-kind owner with role `sqlite-maintenance` (`:288-291`, `:359-369`; `gateway-state-owner-record.ts:163`). In production the retry costs futile work: 3 custody-guard reads + 3 failed dispatches per Gateway-bound cleanup whose Gateway closed. |
| recommendation | **(a) narrow product fix** in the fork's continuation code: do not arm the delete-failure retry when a Gateway-bound cleanup failed because its Gateway's execution scope closed (`AsyncWorkScopeClosedError`). Every retry dispatches into the same closed scope, so none can succeed. Sketch, failing-first test, consumer runs and V1 proof in §4. No upstream issue for the schema-lease race (§4.5). |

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
   `assertStateDatabaseAccessAtOwnerPath` (`:693-705`) sees a local non-gateway owner → `assertMaintenance` (`:681-691`) → the job captured no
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

### 3.3 V1: CI's batch 1 with natural arming (no arm; the real shutdown file arms), gate on, `RACE_SLOW_OPEN_MS=1500`
Fresh trees, so the vitest results cache is the sentinel's: files with no cached result run in size order (larger first, vitest
`BaseSequencer.sort`). That gives the shutdown file (11,806 B) then the catalog file (10,220 B), CI's order. First attempt (`runs/v1/`): the
inline gate grew the catalog test to 12,998 B, so it ran **before** the shutdown file. All four trees stayed green and the gate timed out
everywhere: nothing had been armed yet, the same as natural run 2. The fix was to move arm and gate into a helper module
(`probes/repro-test-arm-gate-helper-v1b.patch`; catalog test 10,393 B) and rerun on fresh trees (`runs/v1b/`, shutdown → catalog in every tree):

| tree | batch 1 | gate | retries armed | which retry hit the gate | catalog-file owner opens |
| --- | --- | --- | --- | --- | --- |
| 16d33a13 (`probes/repro-probe-fork-v1b.patch`) | **red**: case 6, `StateDatabaseMaintenanceScopeError`, `1 failed \| 91 passed (92)` | hit | 9 (3 modes × 2,1,0) | `agent:main:subagent:graceful-cleanup` (retries left 1), fired 29 ms before the catalog DB's `acquireSchema` | 8 (shutdown file 6) |
| 906c2387 (same patch) | **red**, same | hit | 10 (one re-arm at `left=0`: the guard-failure/deferred branch, §5) | the same graceful retry, fired 418 ms before | 6 (shutdown file 7) |
| 7e596ee0 (`probes/repro-probe-upstream-v1b.patch`) | green | timeout | 0 | — | 5 (shutdown file 3) |
| 16d33a13 + fix sketch (`probes/repro-probe-fork-v1b-plus-fix.patch`) | **green** | timeout | **0**: the shutdown file's bound post-close cleanups now report `"failed"` once | — | **5** (shutdown file 6: its own in-test guard reads remain, inside its tests) |

The retries the real upstream shutdown test leaves behind at the fork reach case 6 of the next file, and the same gate reds both fork
SHAs. The fix sketch removes them and nothing else changes: 92/92.

### 3.4 Natural (no gate, no slow open) traced batch 1
| SHA | runs | red | notes |
| --- | --- | --- | --- |
| 16d33a13 | 3 | **1** (run 1: CI order; `1 failed \| 91 passed (92)`, CI's exact frames `:689 ← :703 ← :557 ← heartbeat :623 ← broker-reply :191 ← admission :439`) | in the red, case 6's first state-DB touch was refused while the retry's custody `ensureReady` held the cold-open lease (owner-open at case 6 start; case 6 never reached its own placement read) |
| 7e596ee0 | 3 | 0 | |

## 4. Recommendation: (a) narrow product fix

### 4.1 The fix (`fix-sketch/fix-sketch.patch`: sketch only, not on any PR branch)
In `deleteSubagentSessionForCleanup`'s delete-failure branch (`subagent-session-cleanup.ts:278-293` @ 16d33a13):
```ts
    // A cleanup bound to a Gateway whose execution scope has closed would retry into that same
    // closed scope, so no retry can delete the child: report the failure once.
    const deleteFailureRetries =
      params.gatewayBinding && error instanceof AsyncWorkScopeClosedError
        ? 0
        : (params.deleteFailureRetries ?? DEFAULT_SESSION_CLEANUP_DELETE_FAILURE_RETRIES);
```
(plus `AsyncWorkScopeClosedError` in the existing `../../../shared/async-work-scope.js` import). 8 lines changed in one file. The log line then reports
`retriesRemaining=0` for this case.

### 4.2 Why this is correct product behaviour, not test-quieting
- The retry exists so a delete that can succeed later gets another chance. A Gateway-bound cleanup dispatches through the captured Gateway's
  `context.trackExecution` = `connectionWork.track` (`server-request-context.ts:285`). A closed `AsyncWorkScope` rejects every later `track`
  (`async-work-scope.ts:94-97`). The shutdown file shows all 3 retries failing with the same `AsyncWorkScopeClosedError`
  (`runs/shutdown/…cleanup-events.jsonl`). The retries cannot succeed, so they are work left behind after their Gateway retired. Each one
  also reruns the continuation guards against whichever state root is ambient when it fires.
- It restores upstream's contract for exactly this case. Upstream's own test asserts `cleanup()` resolves `"failed"` after close
  (`server.agent-execution-shutdown.test.ts:247`), and upstream does nothing after that.
- Everything else keeps its retries: unbound cleanups (`callGateway` path: `subagent-spawn-cleanup.ts:210`, `sessions-spawn-visible-cleanup.ts:25`),
  bound cleanups failing for any other reason, guard deferrals (live custody / active descendants). The fork's own
  "retries cleanup a bounded number of times" test (unbound) stays green.
- It is a lifecycle fact (the captured Gateway closed), not an authority re-check. The "Decide authority once" rule in AGENTS.md is untouched.

### 4.3 Proof of the sketch, against the real composition
| check | result |
| --- | --- |
| failing-first unit test, `src/agents/subagent-session-cleanup.test.ts` › "does not retry a bound cleanup into its closed Gateway" (in the sketch patch) | **RED at 16d33a13** with the test only (`oc-focused`: `expected "vi.fn()" to be called 1 times, but got 4 times`; `runs/unit/unit-test-only-16d33a13.RED.log.txt`); **PASS 7/7 with the fix** (`runs/unit/unit-fix-16d33a13.PASS.log.txt`) |
| real composition (V1b batch, real shutdown file arming, case-6 gate) | 16d33a13 red → 16d33a13 + fix **green**, gate timeout, 0 retries armed, catalog file back to upstream's 5 opens (§3.3) |
| every test file that references `deleteSubagentSessionForCleanup` at 16d33a13 (17 files), on 16d33a13 + fix only (`fix-sketch.patch` exactly), one `oc-focused` run each, 1 worker | **17/17 PASS, 224 tests** (`runs/consumers/summary.txt`): the 16 that existed before the sketch, including `server.agent-execution-shutdown.test.ts` 3/3 (still asserts `"failed"` after close), `hosted-lifecycle-dispatch.test.ts` 10/10, `subagent-registry.completion-authority.test.ts` 66/66 and the 13 continuation `work-dispatch*` files, plus the cleanup unit file 7/7 |

### 4.4 Blast radius
- Production callers, byte-verified with `git grep` at 16d33a13: 5 (`subagent-announce.ts:582`, `subagent-registry-lifecycle-announce-cleanup.ts:288`,
  `subagent-registry-sweep-cleanup.ts:111`, `subagent-spawn-cleanup.ts:210`, `sessions-spawn-visible-cleanup.ts:25`) plus the retry's own
  re-entry (`:80`). The same 5 callers exist upstream. 3 of them pass a `gatewayBinding` (announce, lifecycle-announce-cleanup, sweep-cleanup). The
  behaviour changes only when one of those fails with `AsyncWorkScopeClosedError`: the call still returns `"failed"` and `onError` still runs,
  and only the 3 retries are dropped.
- GitNexus: index `openclaw-absorb51ff-4b9f10dd@4b9f10dd11`, verdict **STALE** for 16d33a13, scope `subagent-session-cleanup.ts` (that file differs).
  Leads only: `impact` upstream, depth 3, includeTests: 36 (d1 12 / d2 10 / d3 14, 5 modules; a lower bound, LadybugDB 0.16.1). The anchored Cypher
  walk counts 53. The d1 list matches the byte-verified callers plus tests.

### 4.5 The upstream race: no upstream issue
The throw (`gateway-state-owner.ts:681-691`) is upstream's mechanism. In a process with no process owner for a state root, a cold open
installs a `sqlite-maintenance` schema owner, and any concurrent lease-less access in that process gets a retryable internal error
("Retry the command"). It does not wait. Upstream's batch has no detached partner (0/9 natural in the classification lane; the gate times
out 4/4 + 1/1 here), and a live Gateway is exempt (`:693-705`). Failure mode: an owner-less process (test harness, offline CLI)
running two state-DB jobs at once, one of them cold-opening. Likelihood outside tests: very low. Cost of hardening (waiting on the
in-process cold open instead of throwing): new admission-wait machinery in `gateway-state-owner.ts`. Per AGENTS.md "Choose good
compromises", this does not warrant an upstream issue unless a production trigger appears. Named here as an accepted upstream edge.

### 4.6 Why not (b) a named carried flake
The extra opens' *guard reads* are legitimate. The *retries* behind the catalog red are not: they cannot succeed, they outlive their
Gateway, and they are the only reason a detached cold open lands in another file. Observed rate without the fix: natural 1/10 at 906c2387
(classification lane), 1/3 at 16d33a13 here (traced, CI order). With the fix the partner is gone (V1b). Production risk of the *red* is nil
(live Gateway exempt, §Verdict), so (b) would be defensible. But (a) is 8 lines, removes real futile work, and matches upstream.

## 5. Follow-ups (recorded, not done here)
- **Guard-failure re-arm never decrements**: `subagent-session-cleanup.ts:184` (and `:136` for deferrals) re-arms with `params` unchanged, so a
  guard that keeps failing retries every 5 s for the life of the process. Observed once: 906c2387 V1b re-armed `stop-cleanup` at `left=0`
  right after a `left=0` fire (a delete failure at 0 does not re-arm). Deferral retrying while custody is live is intended. A persistently
  failing guard is not bounded. This needs its own owner decision and a test. It is outside the fix above.
- The shutdown test never calls `resetSubagentSessionCleanupForTests()`. With the fix nothing is left armed, so no test change is needed. Editing
  the upstream test to hide fork behaviour was rejected.
- Second fork reader: the session-maintenance preserve provider (`subagent-registry-maintenance.ts:60`, #1544) adds 72 shared-state reads per batch-1
  run (0 upstream), 0 cold opens. Not a partner here. Worth knowing if shared-state contention ever matters.

## What this lane did not do
- No product-code change on any branch; the lane branch carries only `lane-evidence/` and this file. No dispatch, rerun, merge, deploy; no
  `gh auth switch`; nothing under `src/skills/**`.
- No GitNexus refresh (full analyze ~4.9 h); graph numbers are STALE-index leads, every cited line is byte-verified with git at 16d33a13.
- Throwaway trees left in place (detached, probe patches only): `/tmp/ssrt-wt.kMRWIc/{trace,repro,v1,v1b,fix,unit,v1b-fix}-*` (`unit-16d33a13`
  ended as 16d33a13 + `fix-sketch.patch` exactly, for the consumer runs). Evidence `/tmp/ssrt-ev.a8yKhy`, scripts `/tmp/ssrt-sc.moCnHA`.
- The deterministic gate holds the lease 1.5 s and uses a test-side wait; it proves which caller supplies the overlap, not CI's natural rate.
  CI's exact six-frame chain is reproduced by the natural traced red (§3.4), not by the gate (which reproduces the error class and top frames).

## Commands
```
# throwaway tree with the same-lock deps (no pnpm install)
/tmp/ssrt-sc.moCnHA/mkwt.sh <name> <sha>        # = lane-evidence/.../scripts/mkwt.sh
git -C /tmp/ssrt-wt.kMRWIc/<name> apply lane-evidence/shared-state-reopen-trace/probes/<patch>
# focused / batch runs (CI=true, 1 worker, CPUQuota 200 %, gateway-server config via run-vitest)
scripts/run-focused.sh <tree> <label> <iter> <files...>
scripts/run-batch1.sh <tree> <label> <iter>                       # CI's batch 1, 13 files
SSRT_ARM=1 SSRT_GATE_MS=20000 RACE_SLOW_OPEN_MS=1500 scripts/run-focused.sh <tree> <label> <iter> src/gateway/server.sessions.agent-model-catalog.test.ts   # V2
SSRT_SUPPRESS=retry … (same)                                       # suppression control
SSRT_GATE_MS=20000 RACE_SLOW_OPEN_MS=1500 scripts/run-batch1.sh <fresh tree> <label> 1   # V1b
# unit red/green and consumers
oc-focused --worktree <tree> src/agents/subagent-session-cleanup.test.ts
scripts/run-consumers.sh <tree>
# analysis
python3 -I scripts/sig.py 2 <jsonl...>; python3 -I scripts/analyze.py <jsonl> [detail <file> <n>]; python3 -I scripts/timeline2.py <jsonl> <files> <n>
```

## CI path
`ci: focused-only`. This lane dispatched nothing. Every receipt is a local focused or batch run on ronan (aarch64, Node v26.12.1,
`CI=true`, `--maxWorkers=1`, CPUQuota 200 %), listed in `lane-evidence/shared-state-reopen-trace/runs/results.txt`. The traced red is Mode-B 47623134575
(product `906c238733495e06ad961fdc3e5435146ca1f23c`, workflow headSha `844e500c3ea3abdaca913a2bbbbc49f84b496c8f`), read from the classification lane.
