# Diagnostic run (not a control): the composite's sweeper with console tags

Worktree `/tmp/attr-47289609667-custody-scratch.KEAE1u/diag-16d33a13` = `16d33a13` + `trace/diag-instrumentation.patch`
(6 `console.warn` lines, no logic change: tags at `sweepOnce` START / END / SKIPPED-in-flight / ABORTED-BY-DRAIN,
at `runTick`'s entry, and at `reconcileAcceptedSpawnRollback`'s abort attempt). Same inputs as the controls
(Node 26.12.1, one worker, `oc-focused`, 32G/200% scope). Driver `run-diag.sh`; raw logs beside this file.

## Run 1 of spawn-acceptance: RED (T3 and T16 restart=true), the CI signature

Tag sequence inside the two failed tests (vitest's per-test `stderr |` blocks, `diag-spawn-acceptance.run1.clean.log`):

### T3: a crash

```
[attr-diag] runTick: background tick entering sweepOnce t=1796382712877
[attr-diag] sweepOnce START t=1796382712877
[attr-diag] sweepOnce SKIPPED: another pass in flight t=1796382712879
[attr-diag] sweepOnce SKIPPED: another pass in flight t=1796382712879
[attr-diag] reconcile: abort attempt runId=run-acceptance record=persisted t=1796382713475
[attr-diag] sweepOnce END t=1796382713509
```

### T16: retired authority with pending delivery cannot starve adoption of an unheld arm (restart=true)

```
[attr-diag] runTick: background tick entering sweepOnce t=1796382733330
[attr-diag] sweepOnce START t=1796382733330
[attr-diag] sweepOnce SKIPPED: another pass in flight t=1796382733331
[attr-diag] sweepOnce SKIPPED: another pass in flight t=1796382733331
[attr-diag] sweepOnce SKIPPED: another pass in flight t=1796382733331
[attr-diag] reconcile: abort attempt runId=run-acceptance record=persisted t=1796382733343
[attr-diag] sweepOnce END t=1796382733361
```

Reading: `restartFrom()` → `activateSubagentRegistry()` → `scheduleSubagentRegistrySweep({ delayMs: 0 })`
(`subagent-registry.ts:569`) arms a 0 ms timer; its `runTick` enters `sweepOnce` (START) _before_ the test's
own `testing.sweepOnceForTests()` calls. Those calls hit `if (sweepInProgress) return;`
(`subagent-registry-sweeper.ts:167-169`) and return immediately (two SKIPPED in T3, three in T16: every sweep the
test issued). The background pass is still awaiting its registry write (`recordAcceptedSubagentSpawnRollback`,
`sweep-accepted.ts:71`) and only reaches the abort ~600 ms (T3) / ~12 ms (T16) later, after
`expect(successfulAborts).toEqual([gatewayRunId])` has already read `[]`. No ABORTED-BY-DRAIN tag appeared in the
whole run (count 0): the Gateway drain signal, the state #1597 touched a listener of, plays no part.

## The same test passing (T2 in the same run)

```
[attr-diag] sweepOnce START t=1796382711646
[attr-diag] reconcile: abort attempt runId=run-acceptance record=persisted t=1796382712120
[attr-diag] sweepOnce END t=1796382712125
[attr-diag] sweepOnce START t=1796382712125
[attr-diag] sweepOnce END t=1796382712125
```

Here no background tick started before the test's first sweep; the test's own pass did the record + abort, and the
second pass found nothing. Which of the two orderings happens is decided by whether the 0 ms timer fires inside the
ten `setImmediate` turns `restartFrom()` yields after activation and how long the first pass's awaited SQLite
write takes: a scheduler/IO timing race in the fixture, not a code difference between SHAs.

Totals of this run: `Tests 2 failed | 20 passed (22)`; the launch-dispatch file was then run up to 6 times under
the same instrumentation (see `summary.txt`).

## Launch-dispatch run 3: RED (T11: a dispatched launch whose start, custody and abort all fail is never relaunched)

```
[attr-diag] runTick: background tick entering sweepOnce t=1796382793257
[attr-diag] sweepOnce START t=1796382793258
[attr-diag] sweepOnce SKIPPED: another pass in flight t=1796382793263
[attr-diag] sweepOnce SKIPPED: another pass in flight t=1796382793263
[attr-diag] reconcile: abort attempt runId=run-launch-dispatch record=persisted t=1796382793272
[attr-diag] sweepOnce END t=1796382793275
```

Same ordering: the background tick's pass is in flight, every test-issued sweep is SKIPPED at the guard, the abort attempt lands after the assertion. ABORTED-BY-DRAIN count in this run: 0.
