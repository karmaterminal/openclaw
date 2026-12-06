# output.md — lane `classify-906c2387-new`

Classify the 2 reds of candidate-3 Mode-B run 47623134575 (product `906c2387`, workflow `844e500c`) that are new against both
references (A 47583451078 @ `f5bf3e1c`, B 47289609667 @ `16d33a13`). Source, logs and local focused tests only. No dispatch, rerun,
merge or deploy. `src/skills/**` untouched. No product or test edit was committed: probes lived in throwaway worktrees under
`/tmp/classify-906c2387-wt.qF9xQn/`, and their patches are banked under `lane-evidence/classify-906c2387-new/`.

## Verdicts

| # | red (shard, pod) | 🌻 class | cause class | implicates #1598 / #1599 / #1600? | composite code? |
| --- | --- | --- | --- | --- | --- |
| 1 | `src/agents/command/attempt-execution.continue-work-token.test.ts:216:36` › "bare CONTINUE_WORK:N token arms a durable wake and re-drives the SAME subagent (hop-2 executes)", `expected "vi.fn()" to be called 1 times, but got 0 times` (compact-large-3 / `core-runtime-infra-storage-state-hosted-9`, X64 AMD Ryzen 9 5900HX pod) | **shared** between the candidate and the fork base (906c2387 = 16d33a13). The test does not exist upstream (7e596ee0: absent). | **Fixed real-time margin.** The test waits a fixed `setTimeout(150)` after `runTurnOne` returns; the detached work timer's re-drive lands 90–157 ms later on ronan at CPUQuota 200 %, 120–187 ms at 100 %, and 294–698 ms at 50 %. The cand3 pod ran the same 64-file sub-shard 73 % slower than A's pod. | **No.** 16d33a13..906c2387 touches nothing on this path except `openclaw-agent-db-lease-rows.ts`. #1599's function runs 4× in this file with 0 changed decisions (recorder). The base reds the same way. | **Yes, as the owner of the margin**, not as a new defect: the test and its whole product path (continuation work dispatch) are fork-only. |
| 2 | `src/gateway/server.sessions.agent-model-catalog.test.ts` › "prepares session lifecycle selection for agent-choice", `StateDatabaseMaintenanceScopeError` at `gateway-state-owner.ts:689` ← `:703` ← `:557` ← `:623` ← `sqlite-worker-broker-reply.ts:191` ← `sqlite-worker-operation-admission.ts:439` (compact-large-40 / `agentic-control-plane-agent-chat-hosted-2`, ARM64 pod) | **composite-only, carried from the fork base** (low rate): reproduced naturally at 906c2387 only (1 of 10 batch-context runs; 0 of 9 at 7e596ee0; 0 of 3 at 16d33a13; 0 of 18 focused at each SHA). The throw path and all 26 files of the sub-shard are byte-identical upstream. | **Same-process state-DB race, upstream mechanism, composite partner.** A cold open of the file's state DB holds a per-job schema lease (owner record `sqlite-maintenance`, this pid) across awaits. A second, lease-less job on the same DB inside that window throws. The composites (906c2387 and 16d33a13) re-open the shared-state store more often in this batch (44–45 vs 40; catalog file 8 vs 5). Under a slowed cold open, only 906c2387 put a concurrent second open inside case 6's window (3 of 12 vs 0 of 12) (§2.4). | **No.** `clearAgentDatabaseLeaseVerifications` (the only #1599 code) is called **0** times in the focused file ×3 and in the whole 26-file sub-shard that reproduced the red; the recorder's positive control fires (2 calls, 1 diverging). The fork base 16d33a13 already shows the extra re-opens (44). #1598 (TUI PTY tests) and #1600 (lifecycle test) are test-only. | **Yes, as the race partner (fork-base behaviour):** the composite's `sessions.patch` / denied `sessions.create` paths reach the shared-state store where upstream's do not. The exact fork caller is not named (async stacks end at the store worker). |

## 1. `attempt-execution.continue-work-token.test.ts` — fixed 150 ms margin

### 1.1 CI evidence (`lane-evidence/classify-906c2387-new/ci/cl3-target-case-lines.txt`)
- Assertion `src/agents/command/attempt-execution.continue-work-token.test.ts:216:36`, `expect(getReplyFromConfigMock).toHaveBeenCalledTimes(1)`, after
  `await new Promise((resolve) => setTimeout(resolve, 150))` (`:209-212`). Target case **5288 ms**; siblings 4094 / 4514 / 4916 ms.
- Pod: `cpuModel` AMD Ryzen 9 5900HX, 16 logical CPUs, share 8 cpu / 32 GiB, 4 vitest workers. Sub-shard Duration **438.90 s**; 704 tests.
- Same sub-shard in run A (`f5bf3e1c`, green): Intel i9-14900KS, 32 CPUs; Duration **253.52 s** (cand3 is +73 %); target case **3207 ms**;
  siblings 1986 / 1994 / 2595 ms. Same 64 files and 704 tests. The cand3 pod ran this file about 2× slower.

### 1.2 Path (all fork-only; byte-identical at 16d33a13 and 906c2387)
`runAgentAttempt` → `startAttemptContinuation().run` (`attempt-execution.continuation.ts:212`) extracts the bracket `CONTINUE_WORK:1` signal
and **awaits** `scheduleSpawnInitContinueWorkWake`. That enqueues the durable `continuation_work` record and arms
`armWorkTimer(fireIn=0)` (`work-dispatch.ts:172`; `setTimeout(0).unref()`), then finalizes chain state and returns. When the timer fires,
`dispatchPendingContinuationWork` runs `finalizeAnchorPendingWork`, `consumePendingWork` (CAS claim), `refuseStaleContinuationWork(wake)`
and two durable peeks. Then `executePendingContinuationWork` → `driveContinuationTurn` (8 dynamic imports in one `Promise.all`,
`loadSessionEntry`, `refuseStaleContinuationWork(adoption)`, the durable turn-start fence `markPendingWorkTurnStarted`, another
`loadSessionEntry`), and only then `getReplyFromConfig`. Every durable step is a SQLite worker round trip, and none has a time bound.

### 1.3 Measured margin (probe: `lane-evidence/.../probe/cwt-probe.patch`)
The probe adds no wait of its own: it times runTurnOne and the first `getReplyFromConfig` call, keeps the shipped 150 ms verdict
(`callsAt150`), then waits on the call itself for the latency.

| CPUQuota | mode | samples | hop-2 after runTurnOne returns (ms) | red at 150 ms |
| --- | --- | --- | --- | --- |
| 200 % | CI=true | 8 | 97–123 (median 106) | 0/8 |
| 200 % | no CI | 7 | 90–134 (median 116) | 0/7 |
| 200 % | CI=true, first run in a fresh tree (cold transform cache) | 1 | 157 | 1/1 |
| 100 % | CI=true | 4 | 120–187 (median 159) | 2/4 |
| 50 % | CI=true | 4 | 294–698 (median 448) | 4/4 |

The no-CI 200 % row has 7 samples: iteration 1 was lost to a runner `env` argument-order bug (`probe/q200-noci-01.envbug.log`).

**Margin finding:** yes, the fixed 150 ms wait is the cause, the same class as A's lifecycle 1 s `vi.waitFor` (cured in #1600). On ronan
at full speed hop-2 already uses 60–90 % of the budget; at half speed it overruns about half the time. The cand3 pod's ~2× slowdown is
about ronan at CPUQuota 100 %.

### 1.4 Reds per SHA × runtime
| control | 906c2387 | 16d33a13 | 7e596ee0 |
| --- | --- | --- | --- |
| focused ×9, CI=true (Node 26.12.1 + tsx, 1 worker, CPUQuota 200 %) | 0/9 (case 3163–4228 ms) | 0/9 (3177–4460 ms) | test absent |
| focused ×9, no CI | 0/9 (3208–5101 ms) | 0/9 (3128–4121 ms) | test absent |
| whole sub-shard `core-runtime-infra-storage-state-hosted-9`, CI=true ×3 (exact routing group via `ci-run-node-test-shard.mts`, 1 worker) | 0/3 (2723 / 2775 / 3170 ms) | **1/3** (× 2833 ms, CI's assertion at `:216:36`) | 0/3 (test absent; 59 files / 620 tests) |
| unmodified file, CPUQuota 100 %, CI=true ×3 | **2/3** (case 5292–5993 ms) | **3/3** (5372–5656 ms) | — |
| unmodified file, CPUQuota 50 %, CI=true ×3 | **3/3** | **3/3** | — |

At CPUQuota 100 % the target case takes 5.3–6.0 s locally, about CI's 5288 ms, and reds with CI's exact assertion at both composites.

### 1.5 Failing-first slow-path control and event-wait sketch (`lane-evidence/.../slowpath/`)
`slowpath-controls.patch` adds two cases to the real test file. Both hold hop-2's durable turn-start fence (`markPendingWorkTurnStarted`,
`vi.mock(..., { spy: true })` + `createEnteredGate`, as #1600 did) and then let the real fence run:
- **A (shipped shape: fixed 150 ms wait)** → **red 3/3** (CI=true, no CI, CI=true), `AssertionError: expected "vi.fn()" to be called 1 times, but got 0 times`, CI's exact message.
- **B (event wait)** → **green 3/3**: waits for `fence.entered`, asserts hop-2 has not run yet, releases, then waits on the `getReplyFromConfig` call.

Sketch for the shipped case (`slowpath-controls-plus-sketch.patch`, not committed to `src/`; the decision is 🌊's):
```ts
// hop-2 is the detached work timer's re-drive. Its durable reads have no time bound on a loaded
// CI pod, so wait on the re-drive itself; a missing one fails at the test timeout.
const hop2 = createDeferred();
getReplyFromConfigMock.mockImplementationOnce(async () => {
  hop2.resolve();
  return { text: "hop-2 ran" };
});
await runTurnOne("CONTINUE_WORK:1");
await hop2.promise;
expect(getReplyFromConfigMock).toHaveBeenCalledTimes(1);
```
Under real slowness the sketch holds: at CPUQuota 50 % the event-wait case was green 3/3 (CI=true ×2, no CI ×1; case 13.3–13.7 s) and at
25 % green 1/1, in runs where the shipped shape reds 4/4 at 50 %. The sibling "does NOT re-drive…" also waits a fixed 150 ms, but before a
negative assertion, so slowness can only make it pass vacuously, never red. Out of lane: `subagent-registry.spawn-acceptance-custody.test.ts`
(CARRIED from B) has a fixed 400 ms `quiesce()`; not examined here.

## 2. `server.sessions.agent-model-catalog.test.ts` — same-process state-DB schema-lease race

### 2.1 CI evidence (`lane-evidence/.../ci/cl40-target-case-lines.txt`)
- Failure: `StateDatabaseMaintenanceScopeError` (".. this process holds maintenance ownership without an active schema lease or maintenance scope")
  at `assertMaintenance gateway-state-owner.ts:689` ← `assertStateDatabaseAccessAtOwnerPath :703` ← `assertStateDatabaseReadAtOwnerPath :557` ←
  the `prepareAccess` closure `:623` ← `sqlite-worker-broker-reply.ts:191` (`assertAccess`) ← `sqlite-worker-operation-admission.ts:439` (`grant`). Case 1006 ms.
- Pod: ARM64, 20 CPUs, 2 vitest workers. Batch 1 of the group: `1 failed | 12 passed (13)`, `1 failed | 91 passed (92)`, Duration 184.45 s.
  In run A the same batch was green on the i9 pod (157.96 s; case 2496 ms). The cand3 pod was only about 17 % slower here.
- This error string appears nowhere else in A or cand3 as a real failure (only as test names in `openclaw-state-worker-error.test.ts`,
  `openclaw-state-lease-maintenance-retry.test.ts` and `failure-output.test.ts`).

### 2.2 Mechanism
- `assertPersistedStateDatabaseAccessAllowed` (`gateway-state-owner-record.ts:89`) reads the owner record. If it names **this pid** with a
  non-gateway role (`sqlite-maintenance`), it calls `assertMaintenance`. A worker grant always passes a captured scope
  (`{ maintenanceScope: job.maintenanceScope, schemaLease: schemaLease ?? job.cleanupAccess }`), so the process-global schema lease is
  never consulted, and a job without its own lease throws.
- The owner record exists only while a cold open holds the per-job schema lease: `acquireSchema()` in `sqlite-worker-broker-reply.ts:212`,
  reached from the worker's `schema-maintenance` prepare request (`sqlite-worker-operation-admission.ts:491`), held until that admission finishes.
- In this file, cases 6 and 7 (the two "prepares session lifecycle selection" cases, which call `createGatewaySession` directly) each cold-open
  the file's state DB. Instrumented runs show exactly two `acquireSchema` events for this file's state DB at both SHAs, and a 250 ms slow
  open adds 250–500 ms to exactly those two cases.
- So the red needs a **second, lease-less job on the same state DB during case 6's cold open**.

### 2.3 Reds per SHA × runtime (target case)
| control | 906c2387 | 16d33a13 | 7e596ee0 |
| --- | --- | --- | --- |
| focused ×9, CI=true | 0/9 (2187–2482 ms) | 0/9 (2120–2681 ms) | 0/9 (1965–2545 ms) |
| focused ×9, no CI | 0/9 | 0/9 | 0/9 |
| whole sub-shard `agentic-control-plane-agent-chat-hosted-2` (26 files, exact group), CI=true ×3 | 0/3 | 0/3 | 0/3 (iter 2: an unrelated local red, `server.chat-first-turn-binding.test.ts` 31 s case, load 14) |
| same sub-shard, 906c2387 + passive #1599 recorder | **1/1 red**: CI's exact error and frames (`:689 ← :703 ← :557`), `1 failed \| 91 passed (92)` | — | — |
| batch 1 only (the 13 files that held the case, in CI's order), CI=true ×6, race probe (passive) | 0/6 | — | 0/6 |
| **batch-context natural total** | **1/10** | **0/3** | **0/9** |

File order of batch 1 was identical in the red and green replays (and at all SHAs), so ordering does not explain the difference.
All 26 files of the group, the gateway test harness (`test-helpers.server.ts`, `test-helpers.ts`, `test-helpers.runtime-state.ts`,
`test-helpers.config-runtime.ts`) and the throw path (`gateway-state-owner*.ts`, `sqlite-worker-broker-reply.ts`,
`sqlite-worker-operation-admission.ts`, `session-create-service.ts`) are byte-identical 7e596ee0 = 16d33a13 = 906c2387. The test's two
fork-delta imports are inert here: `session-accessor.ts` only re-exports two more symbols, and `server-sessions.test-helpers.ts` adds an
opt-in `inProcessRequestAuthority` the case never passes (it does not call `directSessionReq`). The static import closure is effectively the
whole repo (12,863 files, 549 fork delta), so import reachability cannot attribute either way.

### 2.4 Window controls (`lane-evidence/.../widen/`, `race/`)
- **Post-open hold** (keep the lease 1000 ms after the cold open finishes): the same case reds first at **both** SHAs (2/2 each), same error
  and top frames (victim: the state read worker, `openclaw-state-read-worker.ts:359`); 300 ms and 0 ms: 0/2 each. This shows the case makes
  lease-less accesses right after its open at both SHAs. It does **not** show an overlap, because those accesses are sequential.
- **Slow open** (delay the cold open's grant 250 or 600 ms while the lease is held, which is the faithful model of a slow pod):
  - **focused file:** 0/12 at both SHAs (no concurrent access in the file alone);
  - **batch 1:** 906c2387 shows an extra cold state-DB open in **3/12** runs (1-min load 13.4, 11.5 and 8.5; the 9 runs without it were at
    3.2–13.9), 7e596ee0 in **0/12**. Twice the extra open landed 0.36–0.39 s inside
    case 6's open of the same DB and was refused with `StateDatabaseMaintenanceScopeError`. Once it landed just after the file ended, on
    the worker's default test-env home DB (`test/test-env.ts:544`). This is consistent with one detached state-DB job, started earlier in
    the batch, that resolves `OPENCLAW_STATE_DIR` when it fires.
- **Who opens the state DB, per file** (`race/origin3-probe.patch`: every broker `open` job recorded with its enqueue stack; batch 1 in CI's
  file order). The composites re-open the shared-state store more often than upstream, in the same files:

  | run | state-DB opens | per gateway-home file (files 1–13 in batch order) |
  | --- | --- | --- |
  | 906c2387 #1 / #2 / origin4 | 45 / 44 / 45 | `1 1 1 1 1 2 2 2 6 2 1 1 1` / `1 2 2 2 6 1 …` (other order) / `1 1 1 1 1 2 2 2 7 1 1 1 1` |
  | **16d33a13** | **44** | `1 1 1 1 1 2 2 2 6 1 1 1 1` |
  | 7e596ee0 #1 / #2 / origin4 | 40 / 40 / 40 | `1 1 1 1 1 1 1 1 5 1 1 1 1` / `1 1 1 1 1 5 1 …` (other order) / `1 1 1 1 1 1 1 1 5 1 1 1 1` |

  Files 6–9 (`server.chat.cli-history`, `server.chat-first-turn-binding`, `server.agent-execution-shutdown`, `server.sessions.agent-model-catalog`)
  re-open their state DB one extra time on both composites. Inside the catalog file the shared-state owner (`openclaw-state-worker-owner.ts`
  `open`, `race/origin4`) opens the store **8×** at 906c2387 vs **5×** at 7e596ee0. Every one of those opens goes through the same upstream path
  (`openclaw-state-worker-store.ts` → owner `open` → `SqliteWorkerInputAdmission.open` → store-writer queue → broker `openAdmitted`), and the
  async stack stops at `openclaw-state-worker-store.ts`, so the product caller that triggers the extra re-opens is not named here.
  Tagged with the current vitest test (`race/origin4-probe.patch`, batch 1 #2), the catalog file's store opens fall in these cases:
  - 906c2387: cases 1, **2** ("patch … harness denied"), **3** ("create … main-provider/main-only … denied"), 4, **5** ("patch selects agent-choice", +7.80 s), 6 (+9.87 s), 8, 9;
  - 7e596ee0: cases 1, 4, 6, 8, 9.

  The composite's `sessions.patch` and denied `sessions.create` paths reach the shared-state store, and upstream's do not. Case 5's store
  access sits about 2 s before case 6's cold open. In `server.agent-execution-shutdown.test.ts`, "settles the original command and finalizer
  before retiring its Gateway" opens the store 3× at 906c2387 and 0× at 7e596ee0. These cases are the lead for whoever names the fork caller.
- Reading: the race window and the throw path are upstream code. The composite (already at the fork base 16d33a13) issues extra shared-state
  re-opens in exactly the files around the catalog file, and only the composite showed a concurrent second open inside case 6's cold-open
  window (3/12 under slow open) and the natural red (1/10). This supports **composite-only**, carried from the fork base, with the race in upstream
  code as the mechanism. The evidence is counts and correlation; the fork caller behind the extra re-opens is not named.

### 2.5 #1599 behavioural reachability (`lane-evidence/.../probe1599/`)
A passive recorder in `clearAgentDatabaseLeaseVerifications` logs every call, and whether #1599 changed the revocation decision
(pre-fix `mayShareAgentDatabaseFile` set vs post-fix set).
- agent-model-catalog focused ×3: **0 calls**. Whole cl40 sub-shard (3 vitest batches, including the reproduced red): **0 calls**.
- Positive control `src/state/openclaw-agent-db-lease.test.ts`: 2 calls, **1 diverging** (#1599's own regression case). The recorder works.
- continue-work-token file: 4 calls (each test's deleted tmpdir agent DB, released without a confirmed close), **0 diverging** (only the released path is held).

#1599 cannot reach (2) behaviourally, and it changes no decision in (1).

## Byte identity
| path | 7e596ee0 | 16d33a13 | 906c2387 |
| --- | --- | --- | --- |
| `src/agents/command/attempt-execution.continue-work-token.test.ts` | absent | `9fa8812e` | `9fa8812e` |
| `attempt-execution.continuation.ts`, `attempt-execution.continue-work.ts`, `auto-reply/continuation/work-dispatch.ts`, `work-dispatch-execution.ts`, `work-store.ts`, `work-operator-continuation.ts` | absent | identical | identical |
| `src/agents/command/attempt-execution.ts` | `3c0b3e64` | `bdc0782b` | `bdc0782b` |
| `src/gateway/server.sessions.agent-model-catalog.test.ts` | `f78ca61a` | `f78ca61a` | `f78ca61a` |
| `session-create-service.ts`, `gateway-state-owner.ts`, `-record.ts`, `-errors.ts`, `sqlite-worker-broker-reply.ts`, `sqlite-worker-operation-admission.ts` | identical | identical | identical |
| `src/config/sessions/session-accessor.ts` | `56b693dc` | `225895f1` | `225895f1` |
| `src/gateway/test/server-sessions.test-helpers.ts` | `2068ec06` | `7542a962` | `7542a962` |
| `src/state/openclaw-agent-db-lease-rows.ts` (#1599) | `b664cb94` | `b664cb94` | `1eac0809` |
| 16d33a13 → 906c2387 whole delta | — | — | lease-rows (+test), lifecycle test (#1600), 3 TUI PTY test files (#1598), 3 test-lines allocations |

## Non-target local reds (classified, out of lane)
- `src/templates/bundled-plugin.preflight.test.ts` ×2 in every cl3 replay at all three SHAs: `security_scan_failed … exec.command parent
  directory permissions`. This is ronan's host permissions (memory: umask-0002 trees), green in CI. Shared host-env, not candidate.
- `src/gateway/server.chat-first-turn-binding.test.ts` › "binds native chat.send…" (31 s case) red once at 7e596ee0 under load 14; green
  in CI and in the other 11 local runs.

## Focused-control detail
Three streams, one per SHA, each in its own checkout with the exact-lock tree, ran concurrently so every SHA saw the same host load.
Within a stream: iter 1..9 × {CI=true, no CI} × {cwt, amc}. Raw logs: `/tmp/classify-906c2387-evidence.zWRKXf/controls/<test>/NN-<sha>-<mode>.log`
(left in place); summary lines in `lane-evidence/.../controls/focused-results.log`; table in `controls/tally-final.md`.

## What this lane did not do
- No dispatch, rerun, merge, deploy; no `gh auth switch`; no edits under `src/skills/**`; no product or test edits committed.
- Local runs used 1 worker (CI: 4 for cl3, 2 for cl40). Load was logged rather than emulated; CPU throttling stood in for pod speed.
- (2)'s fork caller is not named (§2.4). The composite-only reading rests on three things: open counts (44–45 vs 40, the same at the fork base),
  slow-open overlap counts (3/12 vs 0/12) and natural counts (1/10 vs 0/9). No single deterministic red-at-composite, green-at-upstream test
  was built for (2). The post-open hold reds both SHAs, so it does not discriminate.
- Worktrees left in place (all detached, deps hardlinked from `WORKTREES/cont-v9-sentinel`, registered in the shared repo):
  `/tmp/classify-906c2387-wt.qF9xQn/{16d33a13,7e596ee0,replay-*,replay2-*}` (clean) and
  `{probe,probe1599,slowpath,race-*,widen-*,origin-*,origin2-*,origin3-*,origin4-*}` (probe patches only). Evidence dir
  `/tmp/classify-906c2387-evidence.zWRKXf`, scripts `/tmp/classify-906c2387-scripts.kVXVzN`. The lane worktree's `node_modules` is now a
  hardlinked copy (it was a symlink to `source/openclaw/node_modules`).

## Named refs
See `lane-evidence/classify-906c2387-new/REFS.md`.

## Commands
```
# dependency tree (exact lock f180339c, sha256 15febdc4ab511c01…, no pnpm install)
unlink node_modules && cp -al WORKTREES/cont-v9-sentinel/node_modules node_modules   # + 206 nested cp -al
# focused control (one run)
systemd-run --user --scope -p CPUQuota=200% -- env CI=true OPENCLAW_VITEST_RUNTIME=node node scripts/run-vitest.mjs run --config test/vitest/vitest.infra.config.ts --maxWorkers=1 src/agents/command/attempt-execution.continue-work-token.test.ts
systemd-run --user --scope -p CPUQuota=200% -- env CI=true OPENCLAW_VITEST_RUNTIME=node node scripts/run-vitest.mjs run --config test/vitest/vitest.gateway-server.config.ts --maxWorkers=1 src/gateway/server.sessions.agent-model-catalog.test.ts
# sub-shard replay (exact group from routing-plan/planner-matrix.json, group env cleared → 1 worker)
OPENCLAW_NODE_TEST_GROUPS_JSON="[<group>]" OPENCLAW_NODE_TEST_PLAN_CONCURRENCY=1 OPENCLAW_VITEST_MAX_WORKERS=1 OPENCLAW_TEST_PROJECTS_PARALLEL=1 OPENCLAW_CI_TEST_RUNTIME_POLICY=node RUNNER_ENVIRONMENT=github-hosted FROZEN_TARGET=false NODE_OPTIONS=--max-old-space-size=8192 CI=true node --import tsx scripts/ci-run-node-test-shard.mts
```
Scripts: `lane-evidence/classify-906c2387-new/controls/scripts/` (`run-control.sh`, `run-streams.sh`, `replay-subshard.sh`, `run-replays*.sh`,
`run-probe*.sh`, `run-slowpath.sh`, `run-throttle.sh`, `run-1599-*.sh`, `run-batch1*.sh`, `run-race.sh`, `run-widen.sh`, `run-slowopen.sh`,
`run-origin*.sh`, `tally.py`, `import-closure.py`).

## CI path
`ci: focused-only`. This lane dispatched nothing. The run it classifies is Mode-B 47623134575 (product
`906c238733495e06ad961fdc3e5435146ca1f23c`, workflow headSha `844e500c3ea3abdaca913a2bbbbc49f84b496c8f`); receipt and comparison at
openclaw-bootstrap `codeagent/modeb-cand3-906c2387` @ `d07327de0ca2995ea682d8b058eaa1efbd0d1b4e`.
