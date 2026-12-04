# Path trace: the three compact-large-15 custody reds vs the composite delta `abd870c5..16d33a13`

All line numbers are at `16d33a13897316d4cb92949901f57079fbb988f3` (this worktree). The same blobs sit at
`abd870c5` and `151019db` (see `path-identity-across-shas.txt`).

## What the three tests assert

All three assert the same thing at the same point of the same flow: after a simulated process restart
(`restartFrom(crashImage)`) and two explicit sweeps (`testing.sweepOnceForTests()` twice), the armed /
custody row's accepted Gateway run has been aborted exactly once.

| test                                                                           | file:line                                                                              | assertion                                          | received |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- | -------------------------------------------------- | -------- |
| spawn-acceptance T3                                                            | `src/agents/subagents/registry/subagent-registry.spawn-acceptance-custody.test.ts:349` | `expect(successfulAborts).toEqual([gatewayRunId])` | `[]`     |
| spawn-acceptance T10 (second half, after `liftFaults(); abortSucceeds = true`) | `…spawn-acceptance-custody.test.ts:666`                                                | `expect(successfulAborts).toEqual([gatewayRunId])` | `[]`     |
| launch-dispatch T11                                                            | `src/agents/subagents/registry/subagent-registry.launch-dispatch-custody.test.ts:204`  | `expect(successfulAborts).toEqual([runId])`        | `[]`     |

`successfulAborts` is filled by the test's `callGateway` mock when it receives `chat.abort`
(`spawn-acceptance-custody.test.ts:103-117`, `launch-dispatch-custody.test.ts:64-78`).

## The code path under test (direct source)

1. `restartFrom()` (`spawn-acceptance-custody.test.ts:215-235`, `launch-dispatch-custody.test.ts:160-181`):
   `closeOpenClawStateDatabaseForTest()` → `resetSubagentRegistryForTests({persist:false})` →
   `saveSubagentRegistryToSqlite(image)` → `restoreSubagentRunsFromDisk({runs:new Map()})` →
   `initSubagentRegistry()` → `activateSubagentRegistry(resolver)` → 10 × `setImmediate`.
2. `activateSubagentRegistry` (`src/agents/subagents/registry/subagent-registry.ts:557-571`): restores rows,
   then if `subagentRuns.size > 0` calls `subagentSweeper.start()` (:568) and
   `scheduleSubagentRegistrySweep({ delayMs: 0 })` (:569) → `subagentSweeper.schedule` (:103-105).
3. `schedule()` (`src/agents/subagents/registry/subagent-registry-sweeper.ts:116-131`) arms a
   `setTimeout(…, 0)` that runs `runTick()` → `runWithGatewayDetachedWorkAdmission(() => sweepOnce())`
   (:133-146). **This is a background sweep the test did not call.**
4. The test's `testing.sweepOnceForTests()` is `subagentSweeper.sweepOnce` (`subagent-registry.ts:501`)
   = `trackWork(sweepOnce)` (`subagent-registry-sweeper.ts:341`).
5. `sweepOnce()` (`subagent-registry-sweeper.ts:166-337`):
   - `:167-169` **returns immediately when `sweepInProgress` is already true** (no work, no error);
   - `:200-202` returns early when the Gateway restart-drain signal is aborted;
   - armed/custody rows are decided at `:215-230` (`decideAcceptedSpawnCustodyRow`, async) and **one**
     candidate per pass is reconciled at `:316-329` (`reconcileAcceptedSpawnRollback`), after which the
     next pass is only scheduled `1_000` ms later (`:328`).
6. `reconcileAcceptedSpawnRollback` (`src/agents/subagents/registry/subagent-registry-sweep-accepted.ts:33-150`):
   `recordAcceptedSubagentSpawnRollback` (a registry write, :71-78, awaited) then **one** abort attempt
   per pass (:98-107) via `terminateAcceptedCollectorRun`
   (`src/agents/subagents/spawn/subagent-spawn-cleanup.ts:290-335` → `requestAcceptedRunAbort` →
   `callGateway({ method: "chat.abort", … })`, the mocked call that fills `successfulAborts`).

So the abort the tests wait for lands only if one of the test's two explicit `sweepOnce()` calls actually
runs its body, or if the background delay-0 tick from step 3 reaches step 6 before the assertion.
`sweepOnce()` has no queueing: a caller that arrives while another pass is in flight gets `undefined`
back at once (:167-169). Under scheduler contention (the CI pod ran this file with four forks; it was the
second file to start in the `agentic-agents-support-hosted-6` sub-run while all four workers were still
importing), the background tick can be in flight across the awaited registry write (:71) when the test's
sweeps arrive; both test sweeps then return empty, and the assertion runs before the background tick's
abort. The received value is then exactly `[]`, with the test still finishing fast (CI: T10 160 ms, T3
1.5 s, T11 1.7 s) because nothing waited. This is a fixture race on the sweeper's single-flight guard,
present in these blobs at all three SHAs.

## Composite delta overlap: none on the asserted path (the changed modules are loaded, not exercised)

`abd870c5..16d33a13` changes six files (`composite-delta-commits.txt`, `composite-delta-abd870c5..16d33a13.diff`):

| changed file                                                                                                                                                      | loaded by these tests?                                                                                                                                                                                                                                                                                                                 | on the asserted path?                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/sessions/session-controller.mailbox-cleanup.ts` (#1597 removes `bindSessionControllerMailboxRestartDrain` and its module-level `followedRestartDrainSignal`) | Yes, transitively: registry modules import `session-controller.mailbox.ts` (e.g. `subagent-controller-inputs.ts`, `subagent-registry-lifecycle-announce-cleanup.ts`, `subagent-requester-delivery.ts`), and `session-controller.mailbox-dispatch.ts` imports `mailbox-cleanup.ts`; a static walk from the two test files reaches both. | **No.** At `abd870c5` the removed function had exactly one call site, `session-controller.mailbox.ts:291` inside `reserveOrJoinSessionControllerSource` (reached only through `reserveSessionControllerSource`, :244-249, i.e. when a session-controller source is reserved for a turn). The sweeper → `reconcileAcceptedSpawnRollback` → `terminateAcceptedCollectorRun` → `chat.abort` path that fills `successfulAborts` reserves no controller source and reads no mailbox. The function itself only subscribed an `abort` listener on `getGatewayRestartDrainSignal()`; it never aborted, reset or read the sweeper's state or the admission singleton, and the sweeper's own drain check (`sweeper.ts:171,200`) reads that singleton unchanged. |
| `src/sessions/session-controller.mailbox.ts` (drops the import and the :291 call)                                                                                 | Yes (same graph).                                                                                                                                                                                                                                                                                                                      | No, same reason.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `src/auto-reply/reply/agent-runner-steer-adoption.question-recovery.test.ts` (#1595 fixture)                                                                      | No. `src/auto-reply/**` is not in the `agents-support` project (`test/vitest/vitest.agents-paths.mjs:112-126` includes `src/agents/*/**/*.test.ts` only), so it did not share the vitest run.                                                                                                                                          | No.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `src/auto-reply/reply/dispatch-from-config.ingress-cancellation.test.ts`                                                                                          | No, same reason.                                                                                                                                                                                                                                                                                                                       | No.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `scripts/lib/plugin-sdk-declaration-budget.mts`                                                                                                                   | No (declaration-size ratchet, not loaded by tests).                                                                                                                                                                                                                                                                                    | No.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `docs/absorb/cont-v9-resolutions.md`                                                                                                                              | No (docs).                                                                                                                                                                                                                                                                                                                             | No.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

Does #1597's removal of `bindSessionControllerMailboxRestartDrain` change the restart/restore behaviour
these tests exercise? **No.** The tests' "restart" is `restartFrom()`: it never marks the Gateway as
draining (`markGatewayRestartDraining`, `gateway-work-admission.ts:352`) and never reserves a
session-controller source, so at `abd870c5` the binder was not even called on this path. The one place
the drain signal is aborted in these runs is the non-isolated runner's per-file
`resetGatewayWorkAdmission()` (`test/non-isolated-runner.ts:702`, `gateway-work-admission.ts:721-735`),
which fires after a file's tests have finished and immediately replaces the controller; whatever the
old listener did to mailboxes at that moment (clear waiting inputs of files that had reserved sources)
concerns session-controller state, which the three assertions never read. The admission singleton
(`gateway-work-admission-state.ts:44`) is untouched by the delta.

## Byte identity

`git diff --stat abd870c5 16d33a13 -- src/agents/subagents src/agents/spawn-pipeline.ts
src/process/gateway-work-admission.ts src/process/gateway-work-admission-state.ts src/state
test/non-isolated-runner.ts test/setup.ts test/vitest test/helpers` is empty. Against `151019db` the
only differences on those paths are one unrelated test
(`subagent-spawn.continuation-operator-grant.test.ts`, 1 line) and a database-workers path list.
Per-file blob ids for the two tests, the sweeper, the accepted-sweep module, the registry, the
acceptance module, the run manager, the spawn pipeline, the spawn cleanup/collector modules, the
admission modules, the non-isolated runner and the two vitest configs are identical at all three SHAs
(`path-identity-across-shas.txt`).

## History of the same signature in CI

- run `46491089202` at `151019db` (fork base), shard `compact-large-18`, sub-run
  `agentic-agents-support-hosted-7`: `T10 … expected [] to deeply equal [ 'run-acceptance' ]` at
  `spawn-acceptance-custody.test.ts:666` (identical assertion and line), file 5th to start in the 4-fork
  sub-run; totals 2087 passed / 1 failed (`ci/run-46491089202-compact-large-18-*`).
- runs `47053171679` and `47101179775` at `abd870c5`: `compact-large-15` 2823 passed / 0 failed; no
  custody mention anywhere in either aggregate.
- run `47289609667` at `16d33a13`: `compact-large-15` 2820 passed / 3 failed (the three above); total 2823,
  the same test population as the `abd870c5` runs.
