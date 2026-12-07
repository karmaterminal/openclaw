# classify-yield-wait: `server.subagent-yield-wait-scope.product` red (Mode-B 47682844386)

Lane `classify-yield-wait`, dispatched by 🌿 frond-scribe (🌊 01:03Z / 01:04Z, 2026-12-07). Source, logs and local focused tests only. No
dispatch, rerun, merge or deploy. `src/skills/**` untouched. CI path: **focused-only** (local controls on ronan). No Mode-B was run by this lane.

## Verdict

- **Classification: `shared`.** The red reproduces locally at upstream `7e596ee0`, composite `16d33a13` and candidate `99860b13`, in
  unmodified trees, with the CI signature (`Error: requester never spawned the child` at
  `src/gateway/server.subagent-yield-wait-scope.product.test.ts:279:41`, case ≈33 s).
- **Cause class: an upstream SQLite descriptor-admission race that fails the requester's turn, which the test reports as a 30 s
  timeout.**
  - About 1.5 s after `chat.send`, the requester's turn fails with `AggregateError: SQLite worker failure and cleanup failed`. The
    host-side refusal underneath is `SQLite descriptor custody changed during admission`
    (`src/infra/sqlite-database-admission-record.ts:458`).
  - The test only waits on its spawn deferred, so a turn that died at 1.5 s reads as "requester never spawned the child" when the
    30 s `within` expires.
  - Every file in that chain is byte-identical at all four SHAs.
- **Runtime-sensitive:** CI=true (Node) only. It never reproduced under the local default (Bun): 0/48 Bun runs.
- **Load:** the red is sensitive to host contention, in the sense of a race, not starvation. It is not a slow pod overrunning a
  margin. 🌊's "load-sensitive *unresolved*" now has a shape.
  - At both upstream and candidate it reds at CPUQuota 200 % under normal host contention (load ~7–12, close to CI's 9.5): 17/80 CI=true
    runs across the three SHAs.
  - Under low host load (~2–3) it reds 1/18 (upstream 1/9, candidate 0/9).
  - At 100 % and 50 % quota it reds 0/18, at both SHAs. Those rounds also ran at lower host load. 17/80 vs 0/18 gives Fisher p ≈ 0.04.
  - Starving the test's own CPU does not raise the rate. More concurrent host activity apparently does.
  - Passing cases never come near the 30 s budget: time-to-spawn is 3.4–4.9 s (median 3.8 s) at both SHAs. A case either spawns in
    about 4 s or its turn fails outright. There is no slow tail.
- **Fork code is on the path, but the failing component is upstream.**
  - V8 coverage between `chat.send` and the spawn receipt executes changed lines in 172 fork-delta files (61 fork-added).
  - Nothing in the failing chain is fork delta.
  - The candidate-only delta over `16d33a13` executed no changed line in that window: #1599 `openclaw-agent-db-lease-rows.ts`, #1602
    `subagent-session-cleanup.ts`.
  - #1598, #1600 and #1601 are test-only and outside this file's import closure.
  - The red rate is not distinguishable between candidate and upstream (below).
- **No cure, no clearance.** This is a flake every SHA carries, upstream included. One green run of it at `99860b13` clears nothing, and
  nothing in this lane cures it.

## The red (from the shard log)

- Run 47682844386, shard `compact-large-38`, group `agentic-control-plane-runtime-state-hosted-2`, slice 7 (14 files, 49 tests):
  `1 failed | 48 passed`. The pod `oc-8cpu-32gb-dx6fd-runner-lpq2x` was ARM64 and was scheduled on **ronan**, this host
  (`prelim/arc-placement-snapshots.txt` 18:56Z: two runner pods on ronan). The shard started at load average 9.51.
- The group ran with `OPENCLAW_VITEST_MAX_WORKERS=2`. The failing case ran from ≈54.9 s to 88.2 s of its worker
  (≈18:59:50–19:00:23Z) next to `server.subagent-stop-followup.product.test.ts` on the other worker. That file's four cases in the window
  took normal times (8272/8136/8043/7656 ms), so the pod was not starved. ronan's 15-minute snapshot cron job ran 19:00:06–19:01:20Z.
- In the same worker the file's other cases took 17737/9054/9377/9094 ms before the red and 10029 ms after it. The red case took
  33340 ms: 30 s of waiting plus setup and teardown.
- **The CI log cannot show the cause.** Test runs silence Gateway console logs unless `OPENCLAW_TEST_CONSOLE=1`
  (`src/logging/console.ts:30`), so the turn error never reaches the shard log. "No `subagent-session-cleanup` warning in the shard
  log" proves nothing.
- Byte identity: the test file is blob `2bf9ee29` at `7e596ee0`, `16d33a13`, `906c2387` and `99860b13`. Its test-side helpers are
  identical too: `server.subagent-stop-settlement.product.test-support.ts`, `test-helpers.e2e.ts`, `gateway-provider-fixture.test-support.ts`,
  `subagent-registry.test-helpers.ts`, `openclaw-test-state.ts`, `test/helpers/*` and `test/setup.ts`.

## What must happen inside the 30 s, and what fails

The case's path is `chat.send` → requester turn → first model request (the fixture answers with `sessions_spawn`) → `sessions_spawn`
runs → second model request carrying the receipt → the fixture resolves `spawned`.

Phase probe (scratch trees only), CI=true, 200 %, 188 passing cases:

| SHA | chat.send → first model request (median) | chat.send → spawn receipt min / median / p95 / max |
| --- | --- | --- |
| `7e596ee0` | 3508 ms | 3391 / 3817 / 4368 / 4916 ms (94 cases) |
| `99860b13` | 3555 ms | 3440 / 3855 / 4427 / 4875 ms (94 cases) |

In every red case:

- The case's model server received **zero** requests.
- No command lane held or queued work, and no agent run was live (sampled every 5 s).
- Session `main` had no entry.

With Gateway logs on (`OPENCLAW_TEST_CONSOLE=1 OPENCLAW_LOG_LEVEL=warn`), each red case has exactly one
`[diagnostic] message processed: … messageId=<that case's chat.send key> sessionKey=agent:main:main outcome=error duration≈1.5 s
error="AggregateError: SQLite worker failure and cleanup failed"`. Across the logged lanes that is **11 of 11 red cases**: 7 at `99860b13`
and 4 at `7e596ee0`. No passing run has a turn error.

The failure chain, read from instrumented scratch trees, with every file upstream-identical:

1. The worker requests database-admission facts from the host (`sqlite-worker-database-admission-relay.ts`). The host prepares
   descriptor custody (`sqlite-database-admission-descriptor.ts:139–187`). It looks up `state.registry.descriptors.get(key)`, then awaits
   `fs.open` and `fs.fstat`, then calls `retainDescriptorCustody`.
2. A second host-side admission for the same file that registers inside that gap leaves this one holding a different descriptor.
   `retainDescriptorCustody` throws **`SQLite descriptor custody changed during admission`** (`sqlite-database-admission-record.ts:458`).
   This was captured in 3/3 instrumented reds, 2 at U and 1 at C.
3. The worker throws `SqliteWorkerError(unavailable) "SQLite admission facts exchange failed"` (`…admission-relay.ts:158`). The cleanup
   adds `AggregateError "SQLite worker admission cleanup failed"` (`sqlite-worker-broker-reply.ts:682`). They combine as
   `AggregateError "SQLite worker failure and cleanup failed"` (`:556`), the turn fails, and the error lifecycle cannot append its failed
   notice (`session-entry-missing`).

**Likely other opener (association, not traced):** the Gateway's startup managed-worktree maintenance pass (`src/gateway/worktree-maintenance.ts`,
started by `server-maintenance.ts`, both upstream-identical). It reads session metadata from the same just-created agent DB.

- Every red case also logs `[health] managed worktree cleanup failed: … Session metadata unavailable (schema-missing)`: 11/11, against
  30/199 (15 %) passing cases in the same logged runs.
- Every case, passing or red, also logs `[health] transcript cold storage failed: SQLite database path identity changed`. That is the
  cold-storage job meeting the same cold DB.

A custody-registration trace naming both openers was not built.

## Controls (unmodified trees, ronan aarch64, `oc-focused` / `node scripts/run-vitest.mjs --maxWorkers=1`, `systemd-run --user --scope -p CPUQuota=…`, interleaved)

`CI=true` makes `scripts/lib/test-runtime.mts` choose Node; without it the run uses the pinned Bun. The per-run probe of the scope's
processes confirmed `bun` vs `MainThread`/`esbuild`. Launcher: Node v24.21.0. Every run used the whole file, all 6 cases in CI order.
`99860b13` rows ran in the lane worktree. After 01:40Z that worktree's HEAD carried output.md-only commits (`9994651f`, `b734e85a`,
`d678bf93`), product tree = `99860b13`.

| SHA | runtime | CPUQuota | host load | runs | red runs | red cases (which) | target case `after/false/false` ms (passes) min/med/max | load max (median) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 7e596ee0 | unset (Bun) | 200% | normal | 10 | 0 | - | 7974/8195/8626 | 7.2 |
| 16d33a13 | unset (Bun) | 200% | normal | 10 | 0 | - | 7865/8243/10180 | 7.5 |
| 99860b13 | unset (Bun) | 200% | normal | 10 | 0 | - | 7679/8327/9206 | 8.8 |
| 7e596ee0 | unset (Bun) | 100% | normal | 3 | 0 | - | 14172/14176/14287 | 6.3 |
| 16d33a13 | unset (Bun) | 100% | normal | 3 | 0 | - | 13723/14198/14972 | 5.8 |
| 99860b13 | unset (Bun) | 100% | normal | 3 | 0 | - | 13988/14015/14184 | 3.9 |
| 7e596ee0 | unset (Bun) | 50% | normal | 3 | 0 | - | 29109/30629/30817 | 5.0 |
| 16d33a13 | unset (Bun) | 50% | normal | 3 | 0 | - | 30306/30595/33796 | 4.4 |
| 99860b13 | unset (Bun) | 50% | normal | 3 | 0 | - | 29906/32703/34305 | 4.2 |
| 7e596ee0 | CI=true (Node) | 200% | normal | 10 | **3** | before/T/T ×2, before/F/T ×1, adopted ×1 | 8930/9811/10346 | 8.1 |
| 16d33a13 | CI=true (Node) | 200% | normal | 10 | **1** | after/F/T ×1 | 8991/9712/10373 | 8.6 |
| 99860b13 | CI=true (Node) | 200% | normal | 10 | **1** | after/F/T ×1 | 8993/9672/10052 | 8.6 |
| 7e596ee0 | CI=true (Node) | 200% | low | 9 | **1** | before/F/T ×1 | 8908/9116/9676 | 2.8 |
| 99860b13 | CI=true (Node) | 200% | low | 9 | 0 | - | 9010/9514/9936 | 3.0 |
| 7e596ee0 | CI=true (Node) | 100% | normal | 3 | 0 | - | 17099/17192/17660 | 5.0 |
| 16d33a13 | CI=true (Node) | 100% | normal | 3 | 0 | - | 17401/17630/17972 | 6.4 |
| 99860b13 | CI=true (Node) | 100% | normal | 3 | 0 | - | 17187/17830/18712 | 4.4 |
| 7e596ee0 | CI=true (Node) | 50% | normal | 3 | 0 | - | 36037/36086/36101 | 6.9 |
| 16d33a13 | CI=true (Node) | 50% | normal | 3 | 0 | - | 35629/36618/37085 | 4.4 |
| 99860b13 | CI=true (Node) | 50% | normal | 3 | 0 | - | 35193/37018/37303 | 6.5 |

- The workorder's ×9 per SHA × runtime at 200 % is the 9 interleaved `p1` rounds. The 10th run in each row is a warm-up or the first
  smoke run, and a red warm-up counts as a red: `w-ci-U` was red.
- "normal" host load means 2–4 of this lane's drivers plus other seat work, load ~7–12, which resembles the CI host's 9.5. "low" means
  this driver alone, load ~2–3.
- Reds land in any of cases 2–6, not just case 5: whichever case's turn loses the race.
- Each red case took ≈33.1–33.4 s.
- Each run's start/end UTC, loadavg before and after, max and 15 s samples, cgroup `cpu.stat` (usage, `nr_throttled`, `throttled_usec`)
  and the per-case ms are in `classify-yield-wait-evidence/results/results-{A,L,test}.tsv`.

Probe lanes (scratch trees: probe-instrumented test file, plus SQLite instrumentation in P5/P6; CI=true, 200 %, normal load):
`7e596ee0` 4/24 runs red (4 cases), `99860b13` 8/26 runs red (9 cases).

All CI=true 200 % runs under normal host load (controls + probes): `99860b13` 9/36, `7e596ee0` 7/34, `16d33a13` 1/10. Candidate vs upstream
is not distinguishable (Fisher p ≈ 0.78; probes alone 8/26 vs 4/24, p ≈ 0.33).

## Whole sub-shard replay (`agentic-control-plane-runtime-state-hosted-2`)

- Exact group from the run's `planner-matrix.json` (102 include patterns), replayed through `scripts/ci-run-node-test-shard.mts` with
  `CI=true`, `OPENCLAW_VITEST_RUNTIME=node`, `OPENCLAW_NODE_TEST_PLAN_CONCURRENCY=1`, `OPENCLAW_VITEST_MAX_WORKERS=1` (the runner takes
  `min(1, group 2)`), `RUNNER_ENVIRONMENT=github-hosted`, umask 022 and CPUQuota 200 %.
- At `99860b13` the 7 slice totals equal CI's exactly: 63, 27, 44+1s, 86+2s, 84, 40, 49 = 396. At `7e596ee0` two group files are fork-only
  (`server.continuation-finished-child-wake.product`, `server.sovereign-startup`), so 100 files run.

| run | SHA | wall s | result | yield-wait file |
| --- | --- | --- | --- | --- |
| s-r1-C | 99860b13 | 2777 | green | 6/6 |
| s-r1-U | 7e596ee0 | 2547 | green | 6/6 |
| s-r2-U | 7e596ee0 | 2436 | green | 6/6 |
| s-r2-C | 99860b13 | 2627 | **slice 7: 1 failed / 48 passed**: `server.subagent-result-verbatim.product.test.ts` "keeps a child result…" `agent.wait` → `status: "error"` (`:106`) | 6/6 |
| s-r3-C | 99860b13 | 2529 | green | 6/6 |
| s-r3-U | 7e596ee0 | 2450 | green | 6/6 |

- The `s-r2-C` red is a sibling, upstream-identical test (blob `7ab6c019` at both SHAs) whose turn failed (`status: "error"`). That is
  the same outward shape, a failed turn at start, but the sub-shard ran without Gateway logs, so its cause is **unconfirmed**.
- Fidelity gap: CI ran the group with 2 workers. Per the workorder and the hard rule, these replays used 1.

## Mode-B history of this case (read-only artifact reads)

The target case passed in every run with a downloadable gate log for its bundle: 6667–12441 ms on X64 and ARM64. Runs:

| run | product | arch | target ms |
| --- | --- | --- | --- |
| 47583451078 | f5bf3e1c | X64 | 6667 |
| 47623134575 | 906c2387 | X64 | 11244 |
| 47289609667 | 16d33a13 | X64 | 12180 |
| 47101179775 | abd870c5 | X64 | 7867 |
| 47053171679 | abd870c5 | ARM64 | 7760 |
| 46848944809 | (routing-plan artifact gone) | X64 | 12441 |
| 46491089202 | 151019db | ARM64 | 8226 |

Older `main` runs predate case 5. Runs whose aggregates keep only red batches have no log, among them the scribe
"upstream-7e596ee0" pin branches, which actually ran product `bb847cd6` (1 shard) and `16d33a13`. This run's red is the only one seen.

## Fork-delta reachability

- **Method:** GitNexus first. Fork `karmaterminal/GitNexus` @ `3c1e686edfc1acaac882927cada121ddd7c47bcc`, CLI 1.6.5. `gnx pick 99860b13`
  found no fresh index (nearest `openclaw-absorb51ff-4b9f10dd`: STALE, ref+5216 commits, 2049 scoped files changed). Building one would
  have loaded the host during the timing controls, so the workorder's source fallback applied, plus a behavioral probe.
- **Probe:** V8 precise coverage (`node:inspector` `Profiler.takePreciseCoverage`) in the vitest fork process, with counts reset at case
  start, before `chat.send` and at the spawn receipt. Each segment's executed ranges were mapped through the inline source maps onto
  `git diff -U0 7e596ee0 99860b13` new-side lines.
- **chat.send → spawn receipt:** 172 fork-delta files with executed changed lines, 61 of them fork-added. Examples: `spawn-pipeline.ts`,
  `subagent-spawn.ts`, `subagent-registry-spawn-acceptance*.ts`, `auto-reply/continuation/{custody-boot,delegate-dispatch-recovery,
  custody-orphan-reaper,work-dispatch}.ts`, `session-system-event-adoption.ts`, `no-op-rearm-guard.ts`.
  - The fork's continuation recovery boot (`server-runtime-services.ts` `startPendingContinuationRecovery`, a 1.4 s timer after
    runtime services start) runs inside that window.
  - Full list: `classify-yield-wait-evidence/forkdelta-executed-chat-to-spawn.tsv`.
- **Case setup segment:** 20 fork-delta files.
- **#1599, #1602 (the candidate's production delta over `16d33a13`):** no changed line executed in case setup or chat→spawn.
- **#1598, #1600, #1601:** test-only (`tui-pty-test-support.ts`, `subagent-registry-lifecycle.test.ts`,
  `attempt-execution.continue-work-token.test.ts`), not in this file's import closure.
- **#1598–#1602 combined:** they cannot cause this red. It reproduces at `16d33a13` and at `7e596ee0`, which contain none of them.
- **The failing chain is upstream-identical at all four SHAs:** `sqlite-database-admission-{descriptor,record}.ts`,
  `sqlite-worker-{operation-admission,database-admission-relay,broker-reply,broker,identity}.ts`, `server-maintenance.ts`,
  `worktree-maintenance.ts`, `logging/console.ts`. In `src/infra/sqlite-database-admission*` and `sqlite-worker*` the fork's only change
  is three command names in `sqlite-worker-request-class.ts`.

## Named refs

| category | ref | full SHA | local = tracking = server |
| --- | --- | --- | --- |
| product (candidate 4) | `karmaterminal/openclaw` `codeagent/cont-composite-cand4b-1598-1599-1600-1601-1602` | `99860b13bd0cae617b0f890dbef0d8339911446f` | yes (ls-remote, 2026-12-07 ~01:40Z) |
| product comparison: composite | `codeagent/cont-composite` | `16d33a13897316d4cb92949901f57079fbb988f3` | server branch head = this SHA |
| product comparison: candidate 3 | `codeagent/cont-composite-cand3-1598-1599-1600` | `906c238733495e06ad961fdc3e5435146ca1f23c` | server branch head = this SHA |
| upstream base | upstream `7e596ee0` (ancestor of `16d33a13` and `99860b13`) | `7e596ee06d73f1f11fa12886d4c11f9507e66c86` | object present; `merge-base --is-ancestor` checked |
| lane (safe branch) | `karmaterminal/openclaw` `codeagent/classify-yield-wait` | published unchanged at `99860b13bd0cae617b0f890dbef0d8339911446f` before evidence; head in COMPLETE | yes (push + ls-remote each push) |
| CI/workflow | `karmaterminal/openclaw-bootstrap` `ronan/modeb-pin-844e500c` (the red run's; nothing dispatched) | `844e500c3ea3abdaca913a2bbbbc49f84b496c8f` | per the evidence REFS.md |
| presentation | N/A (no PR) | N/A | N/A |
| docs/proof | `karmaterminal/openclaw-bootstrap` `codeagent/modeb-cand4b-99860b13` | `3d2e653cfaf9f9ad9129777bc12dbf118f59e2ca` | branch head = this SHA; read via `git archive` after the owner removed its worktree mid-lane |

## Gaps and uncertainties

- The race's other opener is named by association only (worktree maintenance, 11/11 red vs 30/199 passing). No custody-registration trace.
- Why Bun never reproduces is not traced. Bun's fs callbacks presumably close the `get`→`open`→`fstat`→`retain` window. CI always uses
  Node (CI=true).
- 100 %/50 % quota runs: 3 per SHA per runtime per quota, 0 reds (0/18 CI=true). That is too few to exclude the race there, and those
  runs had lower host load than the 200 % rounds.
- The `s-r2-C` sibling red (`subagent-result-verbatim`) has no logs. Its cause is unconfirmed.
- The sub-shard replay used 1 worker (CI: 2). Mode-B pods are always cold. Local reds clustered in, but were not limited to, runs whose
  first case was cold.
- History is limited to runs whose bundle gate log was downloadable.
- Process slip: one `rm -f` on a variable path (`$EV/results/results-test.tsv.done`, inside this lane's own fresh evidence dir), which
  the workorder forbids. It matched nothing and the originals are intact.

## Follow-ups (not in this lane)

- Upstream: close the descriptor-custody check→open→retain gap in `sqlite-database-admission-descriptor.ts`. For example, the second
  admission joins the first one's custody, or retries once on "custody changed".
- Upstream: make the test observe the requester run's terminal error instead of only the spawn deferred, so a failed turn fails fast
  with its real error. Both are product/test changes for an owner lane.

## Evidence and commands

`classify-yield-wait-evidence/` (this branch) holds:

- `results/*.tsv`: every run. `plan-*.tsv` gives the order.
- `logs.tar.gz`: every run log, with `.phase` timelines and loadavg samples.
- `scripts/`: the drivers, `cov-map.py`, `history.py`, `summarize.py`.
- `probe-patches/`: scratch-tree diffs, never applied here.
- `forkdelta-executed-chat-to-spawn.tsv`.
- `history/`.

Local working dirs (left in place):
`/home/figs/flesh_beast_best_beast/source/WORKTREES/classify-yield-wait-ctl.2vYo5B/`. It contains detached worktrees `wt-16d33a13`,
`wt-7e596ee0` (controls), `wt2-*` (sub-shard), and `wt3-*` and `wt4-*` (probe-patched, uncommitted), plus coverage segments and
history zips. The lane worktree's `node_modules` was re-pointed: unlinked from the lock-mismatched `source/openclaw` install and
hardlink-copied from `WORKTREES/cont-v9-sentinel`, whose `pnpm-lock.yaml` sha256 `15febdc4…` matches.

```bash
# one control run (from the driver):
systemd-run --user --scope -p CPUQuota=200% env -u CI -u GITHUB_ACTIONS -u FORCE_COLOR CI=true \
  PATH=$HOME/.nvm/versions/node/v24.21.0/bin:$PATH oc-focused --worktree <tree> \
  src/gateway/server.subagent-yield-wait-scope.product.test.ts
# logged variant (shows the turn error):  add OPENCLAW_TEST_CONSOLE=1 OPENCLAW_LOG_LEVEL=warn
# sub-shard replay: CI=true OPENCLAW_NODE_TEST_GROUPS_JSON="$(cat group-hosted-2.json)" OPENCLAW_NODE_TEST_PLAN_CONCURRENCY=1 \
#   OPENCLAW_VITEST_MAX_WORKERS=1 OPENCLAW_TEST_PROJECTS_PARALLEL=1 OPENCLAW_CI_TEST_RUNTIME_POLICY=node \
#   RUNNER_ENVIRONMENT=github-hosted FROZEN_TARGET=false OPENCLAW_VITEST_RUNTIME=node NO_COLOR=1 \
#   node --import ./scripts/tsx.mjs scripts/ci-run-node-test-shard.mts
```
