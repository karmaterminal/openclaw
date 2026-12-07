# classify-yield-wait: `server.subagent-yield-wait-scope.product` red (Mode-B 47682844386), WIP

Status: **in progress**. Controls are still running; the numbers below are partial.

## Named refs

| category | ref | full SHA | local = tracking = server |
| --- | --- | --- | --- |
| product (candidate 4) | `karmaterminal/openclaw` `codeagent/cont-composite-cand4b-1598-1599-1600-1601-1602` | `99860b13bd0cae617b0f890dbef0d8339911446f` | yes (ls-remote, 2026-12-07 ~01:40Z) |
| product comparison: composite | `karmaterminal/openclaw` `codeagent/cont-composite` | `16d33a13897316d4cb92949901f57079fbb988f3` | server branch head = this SHA |
| product comparison: candidate 3 | `codeagent/cont-composite-cand3-1598-1599-1600` | `906c238733495e06ad961fdc3e5435146ca1f23c` | server branch head = this SHA |
| upstream base | upstream `7e596ee0` (ancestor of `16d33a13` and `99860b13`) | `7e596ee06d73f1f11fa12886d4c11f9507e66c86` | object present; ancestor checked with `merge-base --is-ancestor` |
| lane (safe branch) | `karmaterminal/openclaw` `codeagent/classify-yield-wait` | published unchanged at `99860b13bd0cae617b0f890dbef0d8339911446f` before any evidence | yes (push + ls-remote) |
| CI/workflow | `karmaterminal/openclaw-bootstrap` `ronan/modeb-pin-844e500c` (the red run's workflow; nothing dispatched here) | `844e500c3ea3abdaca913a2bbbbc49f84b496c8f` | as recorded in the evidence's REFS.md |
| presentation | N/A (classification lane, no PR) | N/A | N/A |
| docs/proof | `karmaterminal/openclaw-bootstrap` `codeagent/modeb-cand4b-99860b13` | `3d2e653cfaf9f9ad9129777bc12dbf118f59e2ca` | branch head = this SHA. The local worktree of that branch was removed mid-lane by its owner, so the evidence was read from the commit through `git archive` |

GitNexus: fork `karmaterminal/GitNexus` @ `3c1e686edfc1acaac882927cada121ddd7c47bcc` (CLI 1.6.5, `~/.local/bin/gnx`). `gnx pick 99860b13`
found no fresh index: the nearest, `openclaw-absorb51ff-4b9f10dd`, is STALE (ref+5216 commits, 2049 scoped files changed). A rebuild would have
loaded the host during the timing controls, so the workorder's fallback (source) applies, plus a behavioral V8 coverage probe (below).

## Facts so far

- The red ran on an ARC pod placed on **ronan**, this host (`oc-8cpu-32gb-dx6fd-runner-lpq2x`, `prelim/arc-placement-snapshots.txt` 18:56Z;
  two runner pods were on ronan then).
- CI ran the group with `OPENCLAW_VITEST_MAX_WORKERS=2`. The failing case ran next to `server.subagent-stop-followup.product.test.ts` on the
  other worker, and that file's four cases inside the failure window took normal times (8272/8136/8043/7656 ms).
- **Reproduced locally, at upstream and at the candidate:** same assertion (`requester never spawned the child`, `within` at `:279`), ~33 s,
  in case 4 `before parking (later turn: true, claimed: true)`. It reproduced in an unmodified `7e596ee0` tree (CI=true, 200 %) and in the
  candidate probe tree (CI=true, 200 %).
- Fork-delta code is behaviorally reachable on the path. A V8 precise-coverage probe between `chat.send` and the spawn receipt found 172
  fork-delta files with executed changed lines. The candidate-only delta over `16d33a13` (#1599 `openclaw-agent-db-lease-rows.ts`, #1602
  `subagent-session-cleanup.ts`) executed **no** changed line in case 5's setup or its chat→spawn window. #1598, #1600 and #1601 are
  test-only and outside this file's import closure.

## Mechanism (from logged probes, 2026-12-07 ~02:30Z)

- With `OPENCLAW_TEST_CONSOLE=1 OPENCLAW_LOG_LEVEL=warn`, every red has a matching failed requester turn: `[diagnostic] message processed:
  channel=webchat messageId=<the case's chat.send idempotency key> sessionKey=agent:main:main outcome=error duration≈1.5 s
  error="AggregateError: SQLite worker failure and cleanup failed"`. Seen at the candidate (`ph4-r2` ×2, `ph4-r3`) and at upstream
  `7e596ee0` (`ph4-r3-U`). One failed turn = one failed case, both ways.
- The test only waits on the spawn deferred, so a turn that failed after 1.5 s reads as `requester never spawned the child`
  (or `root never spawned the requester`) after the 30 s `within`.
- Inner layers (instrumented scratch tree): `SqliteWorkerError code=unavailable "SQLite admission facts exchange failed"`
  (`sqlite-worker-database-admission-relay.ts:158`, upstream-identical) + `AggregateError "SQLite worker admission cleanup failed"`
  (`sqlite-worker-broker-reply.ts:682`, upstream-identical).
- Every case's fresh agent DB also logs `[health] transcript cold storage failed: SQLite database path identity changed`
  (5 per run, passing runs included, both SHAs): the Gateway's startup maintenance (`server-maintenance.ts`, upstream-identical)
  meets the cold agent DB in every case. **Hypothesis, not yet shown:** the turn's facts-exchange refusal is the same cold-open race,
  lost by the turn instead of the maintenance job. The host-side refusal reason is being captured (P6).
- CI's shard log cannot show any of this: tests silence Gateway console logs unless `OPENCLAW_TEST_CONSOLE=1`
  (`src/logging/console.ts:30`). The "no `subagent-session-cleanup` warning" fact is vacuous.
