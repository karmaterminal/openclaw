# cl38-two-worker-interleave — output

Lane: `codeagent/cl38-two-worker-interleave` (test runs only; no product change). Resumed 2026-12-04T03:05Z
after the first run died at the account's weekly quota right after dependency linking.

## Named refs

| category | ref | SHA | local = tracking = server |
| --- | --- | --- | --- |
| product / base (red in CI, frozen under GATES) | `abd870c5` | `abd870c50122a64683c2ed2924db77a3bb0bd600` | object in repo; never checked out or modified by this lane |
| upstream base | `7e596ee0` | `7e596ee06d73f1f11fa12886d4c11f9507e66c86` | my detached control worktree `WORKTREES/cl38b-upstream-7e596ee0` |
| lane base (first lane head) | `codeagent/cl38-verbatim-whole-shard` | `97feb39e7afd3746056e695818566fa6799bc877` | = abd870c5 + tooling/evidence, no product change (verified: `git diff abd870c5 97feb39e -- . ':!lane-evidence'` empty) |
| this lane's safe branch | `codeagent/cl38-two-worker-interleave` | see "Pushed heads" below | pushed at every checkpoint |
| CI / workflow ref | Mode-B run 47101179775, batch `hosted-batch-013`, bundle `compact-large-38`; workflow `openclaw-local-ci.yml` | workflow SHA `844e500c3ea3abdaca913a2bbbbc49f84b496c8f` (batch archive; product SHA `abd870c5…`) | evidence copy under `/home/figs/scribe-archives/evidence-20261203-modeb-47101179775/batch-013-cl38/` |
| presentation ref | N/A | N/A | N/A |
| docs / proof ref | N/A (this file + `lane-evidence/cl38-two-worker-interleave/`) | N/A | N/A |

Dependency sources (workorder): composite ← `WORKTREES/cont-v9-sentinel` (lock `15febdc4…7782`, 207 dirs hardlinked);
upstream ← `deps-sentinels/upstream-7e596ee0` (symlink to a 7e596ee0 scratch worktree; same lock sha256; 207 dirs hardlinked
after fixing `link-deps.sh` to resolve the physical path, since `find` does not descend a symlinked start point).

## What CI did (from the first lane's evidence and the Mode-B archive)

- Bundle `compact-large-38` = 3 groups; group `agentic-control-plane-runtime-state-hosted-2` = 102 gateway-server files with
  env pin `OPENCLAW_VITEST_MAX_WORKERS=2`; the batch runner exported the bundle budget `OPENCLAW_VITEST_MAX_WORKERS=4`
  (`bundle-resources.json` workers=4, `openclaw-local-ci-run-batch.sh:958`), and `mergePlanEnv` in
  `scripts/ci-run-node-test-shard.mts:226-236` takes the min ⇒ **2 workers**.
- The runner split the 102 files into 7 vitest invocations (15,15,15,15,14,14,14 files; `splitTestTargetChunks` order-preserving);
  stripe 7 = the 14 files in `ci/ci-stripe7-files.txt`, 49 tests, 164.81 s, 1 failed.
- Vitest's default sequencer with an empty results cache orders files by size descending; CI's completion order equals the
  stripe's size order exactly, so a fresh-cache replay at the same SHA reproduces CI's file order.
- CI phase of the red: `verbatim#2` started at ≈138.4 s and ran ≈5.1 s beside `settle-turnover` case 4 ("model error",
  ≈134.3–142.5 s) on the other worker; the other worker's sequence before verbatim was visitor-welcome, users-preferences,
  tools-effective.session-access, verbatim#1.
- Pod: cgroup `memory.max` 34359738368, 8 CPUs; Node v26.12.1 (first lane's runtime probe).

## Method (this lane)

`lane-evidence/cl38-two-worker-interleave/tools/run-group.sh` → `systemd-run --user --scope -p CPUQuota=400% -p MemoryMax=32G`
→ live-gateway isolation wrapper (private `/tmp/openclaw`, hidden systemd/dbus; the frond-scribe copy for the first 32 runs, then the vendored `tools/run-isolated-from-live-gateways.sh`) → `run-group-inner.sh` (CI env mirror:
`umask 022`, `NO_COLOR=1 FORCE_COLOR=0`, Node v26.12.1, `CI=true GITHUB_ACTIONS=true`, bundle budget
`OPENCLAW_VITEST_MAX_WORKERS=4`, group pin 2 in the groups JSON, `--max-old-space-size=8192`) →
`node --import ./scripts/tsx.mjs scripts/ci-run-node-test-shard.mts` with `OPENCLAW_NODE_TEST_GROUPS_JSON` = the group
(same `shard_name`/`timing_key`/config/env as CI, `includePatterns` = the files under test). Per run: the vitest results cache
`node_modules/.vite/vitest` is parked (it is hardlinked across the sentinel's worktrees and would reorder by cached duration /
failed-first and write through the shared inode) and recreated empty; a 5 s `ps` sampler inside the pid namespace records the
worker runtime and the number of live vitest fork workers; every output line is stamped with bash `EPOCHREALTIME` so overlaps
can be reconstructed (`analyze-run.sh`). `run-series.sh` runs N replays strictly one at a time.

Groups: `pair5` = settle-turnover + visitor-welcome + users-preferences + tools-effective.session-access + verbatim (CI's two
worker sequences around the red); `pair2` = settle-turnover + verbatim only; `stripe7` = the 14 CI files.

## Results

### pair5 ×10 at `abd870c5` (lane head 97feb39e = abd870c5 + evidence only)

| run | rc | files | tests pass/fail | max concurrent fork workers | wall s | verbatim case 2 | first error |
| --- | --- | --- | --- | --- | --- | --- | --- |
| pair5-r01 | 1 | 5 | 8/1 | 2 | 136 | FAIL | chat.history UNAVAILABLE 'session run changed while reading history; reload the conversation' |
| pair5-r02 | 0 | 5 | 9/0 | 2 | 135 | ok |  |
| pair5-r03 | 0 | 5 | 9/0 | 2 | 133 | ok |  |
| pair5-r04 | 0 | 5 | 9/0 | 2 | 137 | ok |  |
| pair5-r05 | 0 | 5 | 9/0 | 2 | 136 | ok |  |
| pair5-r06 | 0 | 5 | 9/0 | 2 | 135 | ok |  |
| pair5-r07 | 0 | 5 | 9/0 | 2 | 136 | ok |  |
| pair5-r08 | 0 | 5 | 9/0 | 2 | 131 | ok |  |
| pair5-r09 | 0 | 5 | 9/0 | 2 | 136 | ok |  |
| pair5-r10 | 0 | 5 | 9/0 | 2 | 134 | ok |  |

CI stripe 7 for comparison: 14 files, 49 tests, 1 failed, 164.81 s, 2 workers; the verbatim case 2 red there was
`agent.wait` → `status: "error"` after 5086 ms (assertion at `server.subagent-result-verbatim.product.test.ts:106`).

pair5 run 01 timeline (reconstructed from EPOCHREALTIME stamps minus reported durations; `analyze-run.sh`):
verbatim case 2 ran 108.7–117.6 s (8869 ms) on worker B after visitor-welcome, users-preferences, tools-effective.session-access
and verbatim case 1; worker A ran settle-turnover cases 1–4 at 67.3–101.8, 101.8–113.4, 113.4–124.1 and 124.0–133.8 s.
So the red overlapped settle-turnover 'requester reset' and 'explicit stop'; CI's overlapped 'model error'. The red case's
`agent.wait` passed; the failure was the history poll after the completion prompt. Peak cgroup memory ≈7.3–7.6 GiB under the
32 GiB cap (no pressure).



### stripe7 ×5 at `abd870c5` (the 14 CI files, 49 tests, CI's file order)

| run | rc | tests (pass/fail of total) | workers | wall s | verbatim case 2 | errors (first line per FAIL) | what verbatim case 2 overlapped on the other worker |
| --- | --- | --- | --- | --- | --- | --- | --- |
| stripe7-r01 | 1 | 47/2 of 49 | 2 | 332 | FAIL | AssertionError: expected { …(4) } to match object { status: 'ok' }; Error: requester never spawned the child | subagent-settle-turnover (model error) |
| stripe7-r02 | 0 | 49/0 of 49 | 2 | 337 | ok |  | worker-placement-startup-context (profiles-disabled star); worker-placement-startup-context (an ordinary token clie) |
| stripe7-r03 | 1 | 44/5 of 49 | 2 | 490 | FAIL | AssertionError: expected { …(4) } to match object { status: 'ok' }; Error: Gateway plugin metadata is shutting down; finish cleanup before starting another Gate | subagent-settle-turnover (none) |
| stripe7-r04 | 1 | 48/1 of 49 | 2 | 323 | ok | GatewayClientRequestError: session run changed while reading history; reload the conversation | worker-placement-startup-context (profiles-disabled star); worker-placement-startup-context (an ordinary token clie) |
| stripe7-r05 | 0 | 49/0 of 49 | 2 | 324 | ok |  | worker-placement-startup-context (profiles-disabled star); worker-placement-startup-context (an ordinary token clie) |

Stripe observations at `abd870c5` (all five runs: 2 concurrent fork workers in every sampler window, every Node process
`/home/figs/.nvm/versions/node/v26.12.1/bin/node`, zero Bun lines; 14 files, 49 tests = CI's count; dispatch order = CI's size order, completion order per the
"Order fidelity" note below):

- **CI's exact shape reproduced twice (runs 01 and 03):** `agent.wait` for the parent run resolved `status: "error"` within
  6–7 s (CI: 5.1 s) at `server.subagent-result-verbatim.product.test.ts:106`, in both runs while the other worker was inside
  `server.subagent-settle-turnover.product.test.ts` (run 01: case "model error", the same phase as CI; run 03: case "none",
  which itself hung to the 120 s test timeout and cascaded into "Gateway plugin metadata is shutting down" for cases 2–4).
- In the three runs where verbatim case 2 instead overlapped `server.worker-placement-startup-context.test.ts` (runs 02, 04, 05)
  it passed. Whether verbatim lands beside settle-turnover or worker-placement is decided by a few seconds of drift in the
  other worker's queue.
- Two more reds in the same family (a fresh gateway's first `main` turn not completing): run 01 `server.subagent-yield-wait-scope`
  "requester never spawned the child" (30 s `within` at line 412–416), and run 04 verbatim case 1 through the history-read
  refusal below.
- The second failure mode, `chat.history` → `UNAVAILABLE` "session run changed while reading history; reload the conversation"
  (pair5 run 01, stripe run 04): `captureHistoryRunCut` (`src/gateway/server-methods/chat-history-recovery.ts:96-108`) reports
  `run-changed` when the selected in-flight run's `liveTextEpoch` or assistant-item owner differs between the start and the end
  of one history read; `handleChatHistoryRequest` retries once and then refuses
  (`src/gateway/server-methods/chat-history-handler.ts:618-625`). The test polls `chat.history` every 50 ms inside
  `vi.waitUntil`, which rethrows a thrown error immediately instead of retrying, so one retryable refusal fails the case. These
  files are byte-identical at `7e596ee0`.
- Cross-reference: the first lane's whole-bundle replay at **one** worker (`cl38-verbatim-whole-shard`,
  `runs/composite-run1-20261203T165356Z`, rc=1) also redded verbatim case 2 in CI's shape after the stripe's first eight files
  had run in the same process (`isolate: false`), so two workers are sufficient but not necessary for the `agent.wait` error.

Order fidelity: with a fresh results cache Vitest dispatches files by size descending (`BaseSequencer.sort`, cache-less branch),
which is exactly CI's dispatch order for these 14 files; what the logs show is completion order, which equals CI's
first-appearance order in composite runs 01, diag-02 and diag-05 and differs only by one adjacent swap
(usage-cost-agent-scope ↔ subagent-stop-settlement, both ≈3 KB files finishing within milliseconds on the two workers) in the
other green runs and in upstream run 01 (stop-followup ↔ yield-wait-scope, the two files started together). In the runs where
settle-turnover hung for 120 s it naturally completes last, which shifts every later first appearance by one.

### Timings, composite vs upstream (green cases only; median of per-case durations, start offset from the invocation's first line)

| case | composite stripe7, CI env (n) | composite stripe7, file-log (n) | upstream stripe7 (n) | CI (one sample) |
| --- | --- | --- | --- | --- |
| settle-turnover "none" | 11.8 s (4), starts ≈246 s | 11.8 s (5) | 11.5 s (3), starts ≈239 s | 9.3 s |
| settle-turnover "model error" | 12.0 s (4) | 12.1 s (4) | 12.2 s (3) | 8.1 s |
| verbatim case 1 | 9.8 s (4) | 10.2 s (6) | 10.2 s (3) | 7.6 s |
| verbatim case 2 | 10.9 s (3) | 9.8 s (6) | 10.9 s (3) | 5.1 s (red) |
| stop-followup "active source" (first test, includes transform) | 36.3 s (5) | 36.7 s (6) | 36.3 s (3) | 11.7 s |
| worker-placement "profiles-disabled" | 8.5 s (5) | 7.6 s (6) | 7.9 s (3) | 5.5 s |

Composite and upstream run the same cases at the same speed here (aarch64, CPUQuota=400%), about 1.3–1.5× slower than CI's
x86_64 pod per case, and the whole stripe takes ≈320–335 s versus CI's 164.8 s. Whether verbatim case 2 lands beside
settle-turnover (as in CI) or beside worker-placement is a few seconds of drift in the other worker's queue, not a product
difference.

### Logged stripe7 runs at `abd870c5` (`groups-stripe7-filelog.json`: CI env + `OPENCLAW_TEST_FILE_LOG=1`; gateway JSON logs under `runs/<run>/gateway-logs/`)

Each gateway log record carries `_meta.runtimeVersion: "26.12.1"` and `native runtime: {"node":"26.12.1","arch":"arm64"}`
(runtime proven from inside the gateway processes). Instrumented runs are listed separately from the CI-shaped ones above.

| run | rc | tests | verbatim case 2 | red case | gateway log evidence |
| --- | --- | --- | --- | --- | --- |
| stripe7diag-r01 | 0 | 49/0 | ok | — | green baseline: `⇄ res ✓ agent.wait 3510ms bytes=758`, parent run "ended with stopReason=stop" |
| stripe7diag-r02 | 1 | 48/1 | ok | settle-turnover "model error" hung 120 s | its gateway booted 04:23:43.98Z; **04:23:45.792 `message processed … sessionKey=agent:main:main outcome=error duration=945ms error="AggregateError: SQLite worker failure and cleanup failed"`**; 04:23:45.810 `managed worktree cleanup failed: … SessionMetadataUnavailableError: Session metadata unavailable (schema-missing); retry after the agent store is ready`; 04:23:47.287 `webchat session lifecycle persist failed after error: Failed run notice could not be appended: session-entry-missing`; 04:23:47.289 `⇄ res ✓ agent.wait 2446ms bytes=303` (the ROOT turn's wait answered with the error payload; the test then waited for a runner spawn that never came) |
| stripe7diag-r03 | 0 | 49/0 | ok | — | — |
| stripe7diag-r04 | 1 | 45/4 | ok | settle-turnover case "none" hung 120 s, cases 2–4 cascaded ("Gateway plugin metadata is shutting down") | worker 126: boot 04:36:09.77; **04:36:11.721 `message processed … outcome=error duration=947ms error="AggregateError: SQLite worker failure and cleanup failed"`**; 04:36:11.740 `schema-missing` sweep |
| stripe7diag-r05 | 1 | 48/1 | ok (overlapping settle "model error") | yield-wait-scope "before parking (later turn: false, claimed: true)": "requester never spawned the child" (33 s) | worker 127: boot 04:41:55.47; **04:41:58.171 `message processed … outcome=error duration=1808ms error="AggregateError: …"`**; 04:41:58.189 `schema-missing` sweep |
| stripe7diag-r06 | 0 | 49/0 | ok | — | — |

The AggregateError is built by `withSqliteWorkerCleanupFailure` (`src/infra/sqlite-worker-broker-reply.ts:550-559`): an SQLite
worker failure whose retirement/cleanup also failed; its callers are the broker's own slot-failure path
(`sqlite-worker-broker-reply.ts:608,631`) and the usage-cost worker scope (`src/infra/session-cost-usage-worker-scope.ts:227,268`).
The INFO-level record does not carry the two inner errors, so the exact worker and cleanup failure are still unnamed; the
coincident `schema-missing` from the health sweep says the fresh gateway's agent store was not yet readable when its first turn
ran. All of these files are byte-identical at `7e596ee0`. The green runs also show `schema-missing` health-sweep lines and
late `Agent database execution admission is closed` writes from the previous case's gateway in the same worker process
(`isolate: false`), so those alone do not fail a turn.

Housekeeping: `output.md` matches a `.gitignore` pattern in this repo, so `git add output.md` without `-f` aborts the add chain;
two earlier commits silently omitted the pair5 series and this file. Commit `8c0e9c1d` carries them.

### Why `agent.wait` answers `status: "error"` (file:line, from the logged runs)

1. The parent turn's dispatch fails while the run is being prepared: the only error record is the diagnostic
   `message processed: … sessionKey=agent:main:main outcome=error duration≈950–1800ms error="AggregateError: SQLite worker failure
   and cleanup failed"` (`src/logging/diagnostic.ts:381-389`, which prints only the top-level message). The AggregateError is built by
   `withSqliteWorkerCleanupFailure` (`src/infra/sqlite-worker-broker-reply.ts:550-559`) when an SQLite worker operation fails and
   its retirement/cleanup fails too; callers: the broker's slot-failure path (`sqlite-worker-broker-reply.ts:608,631`) and the
   usage-cost worker scope (`src/infra/session-cost-usage-worker-scope.ts:227,268`). The inner `errors` are not logged at any
   level (no debug logging in those files; websocket agent-event summaries need the CLI `--verbose` flag, `src/gateway/ws-log.ts:100-110`,
   `src/global-state.ts:9`), so the failing worker operation is not named by the evidence.
2. The dispatch-error path publishes `{ runId, status: "error", summary, …terminationFields }` into the gateway dedupe cache under
   `chat:<runId>` (`src/gateway/server-methods/chat-send-dispatch-errors.ts:486-510`); it also tries to append a failed-run notice,
   which fails with `Failed run notice could not be appended: session-entry-missing` (`src/sessions/session-run-error.ts:109`, logged
   by `chat-send-dispatch-errors.ts:572-575`) because the `main` session entry does not exist yet in the fresh store.
3. `agent.wait` consumes that cached terminal: `prepareAgentWaitForTurn` → `waitForAgentJob` → `projectAgentJobObservation`
   (`src/gateway/agent-turn/agent-wait.ts:34-113`, `agent-job.ts:413-417,465`) and resolves `{ runId, status: "error", … }` after
   ≈2.5–3.5 s (`⇄ res ✓ agent.wait 2446ms bytes=303` versus the green `bytes=758`). In the verbatim test that is the 5–7 s
   assertion failure at line 106; in settle-turnover / yield-wait-scope the tests instead wait 30–120 s for a spawn that never comes.
4. Coincident in every logged instance (3/3): the health sweep's `managed worktree cleanup failed: … SessionMetadataUnavailableError:
   Session metadata unavailable (schema-missing); retry after the agent store is ready` within 20 ms of the failing turn
   (`src/config/sessions/session-entry-read.worker.ts:201-373` family, reason from `src/state/openclaw-agent-db-readonly-open.ts:65-69`):
   the fresh gateway's agent store was not readable yet while its first turn ran, 1–2 s after `gateway ready`. The gateway starts with
   `deferInspections: true` (`src/gateway/server.ts:176-192`). This is the readiness race the evidence points at, not a proof of it.
5. Not causal: `agent database clean-close receipt: active-leases` at the previous gateway's close (every subagent test closes that
   way, census in the transcript), the `transcript cold storage failed: SQLite database path identity changed` health errors, and the
   late `Agent database execution admission is closed` writes (all present in green runs).

Logged instances of the first-turn failure (CI env + file log; the last row is upstream):

| run | worker | gateway (test) | boot → first-turn error | agent.wait |
| --- | --- | --- | --- | --- |
| stripe7diag-r02 | 124 | settle-turnover, case "model error" | 04:23:43.98 → 04:23:45.79 (945 ms turn) | 2446 ms, 303 bytes |
| stripe7diag-r04 | 126 | settle-turnover, case "none" | 04:36:09.77 → 04:36:11.72 (947 ms turn) | (test hung on runner spawn) |
| stripe7diag-r05 | 127 | yield-wait-scope, case "before parking (later turn: false, claimed: true)" | 04:41:55.47 → 04:41:58.17 (1808 ms turn) | (test hung on child spawn, 33 s) |
| **up-stripe7diag-r01 (upstream `7e596ee0`)** | 131 | settle-turnover, case "none" (then cases 2–4 cascaded) | 05:49:10.39 → 05:49:12.25 (872 ms turn) | (test hung on runner spawn) |

Incident during the upstream controls: the shared isolation wrapper the launcher invoked
(`source/frond-scribe/skills/pr-drift-cure-gates/run-isolated-from-live-gateways.sh`) disappeared from the frond-scribe clone
between upstream run 01 (04:53Z) and run 02 (04:58Z); runs `up-stripe7-r02..05` and `up-pair5-r01..10` exited 127 at exec
in two seconds (rows kept in `runs/*.series.tsv.iso-missing-20261204T0458Z`). The wrapper was vendored into
`tools/run-isolated-from-live-gateways.sh` (same unshare/mount/exec lines as the version used by the first 32 runs; the
plugin-cache copy `openclaw-dev/0.1.27/skills/pr-drift-cure-gates/scripts/`) and those runs were relaunched
(`tools/run-upstream-controls-resume.sh`).

### stripe7 ×5 at upstream `7e596ee0` (same 14 files, same groups JSON, same env, my detached worktree `cl38b-upstream-7e596ee0`)

| run | rc | tests (pass/fail of total) | workers | wall s | verbatim case 2 | failed case | first error | what verbatim case 2 overlapped |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| up-stripe7-r01 | 0 | 49/0 of 49 | 2 | 333 | ok |  |  | worker-placement-startup-context (profiles-disabled star); worker-placement-startup-context (an ordinary token |
| up-stripe7-r02 | 0 | 49/0 of 49 | 2 | 323 | ok |  |  | worker-placement-startup-context (profiles-disabled star); worker-placement-startup-context (an ordinary token |
| up-stripe7-r03 | 0 | 49/0 of 49 | 2 | 313 | ok |  |  | worker-placement-startup-context (profiles-disabled star); worker-placement-startup-context (an ordinary token |
| up-stripe7-r04 | 1 | 48/1 of 49 | 2 | 387 | ok | subagent-settle-turnover.pro revocation after acceptance: model error | Error: Test timed out in 120000ms. | subagent-settle-turnover (model error) |
| up-stripe7-r05 | 0 | 49/0 of 49 | 2 | 309 | ok |  |  | worker-placement-startup-context (profiles-disabled star); worker-placement-startup-context (an ordinary token |

Upstream run 04's red is the settle-turnover "model error" case hanging 120 s at its first ROOT turn (`agent.wait` for `send(ROOT)`
never settled before the test timeout; no file log in this CI-shaped run), the same first-turn family the composite shows. The
verbatim case passed in all five upstream stripe runs; in all five it overlapped worker-placement, not settle-turnover.


### pair5 ×10 at upstream `7e596ee0`

| run | rc | files | tests pass/fail | workers | wall s | verbatim case 2 | first error |
| --- | --- | --- | --- | --- | --- | --- | --- |
| up-pair5-r01 | 0 | 5 | 9/0 | 2 | 129 | ok |  |
| up-pair5-r02 | 0 | 5 | 9/0 | 2 | 130 | ok |  |
| up-pair5-r03 | 0 | 5 | 9/0 | 2 | 128 | ok |  |
| up-pair5-r04 | 1 | 5 | 8/1 | 2 | 129 | ok | chat.history UNAVAILABLE 'session run changed while reading history' on **verbatim case 1** |
| up-pair5-r05 | 0 | 5 | 9/0 | 2 | 132 | ok |  |
| up-pair5-r06 | 0 | 5 | 9/0 | 2 | 131 | ok |  |
| up-pair5-r07 | 0 | 5 | 9/0 | 2 | 133 | ok |  |
| up-pair5-r08 | 0 | 5 | 9/0 | 2 | 132 | ok |  |
| up-pair5-r09 | 0 | 5 | 9/0 | 2 | 131 | ok |  |
| up-pair5-r10 | 0 | 5 | 9/0 | 2 | 128 | ok |  |

### pair2 ×10 at `abd870c5` (settle-turnover + verbatim only, 2 files / 6 tests, 2 workers)

| run | rc | tests pass/fail | workers | wall s | verbatim case 2 | reds |
| --- | --- | --- | --- | --- | --- | --- |
| pair2-r01 | 1 | 4/2 | 2 | 363 | ok | settle-turnover "explicit stop" hung 120 s at its first ROOT turn (second worker idle), "model error" cascaded |
| pair2-r02 | 0 | 6/0 | 2 | 145 | ok |  |
| pair2-r03 | 1 | 5/1 | 2 | 139 | FAIL | **verbatim case 2 `agent.wait` → `status: "error"` in 5957 ms (CI's exact shape)**, overlapping settle-turnover "none"/"requester reset" |
| pair2-r04 | 0 | 6/0 | 2 | 146 | ok |  |
| pair2-r05 | 0 | 6/0 | 2 | 145 | ok |  |
| pair2-r06 | 0 | 6/0 | 2 | 147 | ok |  |
| pair2-r07 | 0 | 6/0 | 2 | 143 | ok |  |
| pair2-r08 | 0 | 6/0 | 2 | 142 | ok |  |
| pair2-r09 | 0 | 6/0 | 2 | 139 | ok |  |
| pair2-r10 | 0 | 6/0 | 2 | 141 | ok |  |

### Logged stripe7 runs at upstream `7e596ee0` (`groups-stripe7-filelog.json`, gateway logs collected)

| run | rc | tests | verbatim case 2 | red case | gateway log evidence |
| --- | --- | --- | --- | --- | --- |
| up-stripe7diag-r01 | 1 | 45/4 | ok | settle-turnover case "none" hung 120 s, cases 2–4 cascaded | worker 131: boot 05:49:10.39; **05:49:12.252 `message processed … outcome=error duration=872ms error="AggregateError: SQLite worker failure and cleanup failed"`**; 05:49:12.272 `schema-missing` sweep — identical to the composite records |
| up-stripe7diag-r02 | 0 | 49/0 | ok | — | no `SQLite worker failure` record |
| up-stripe7diag-r03 | 0 | 49/0 | ok | — | no `SQLite worker failure` record |

## Classification

**SHARED** for both failure modes this lane observed; **the CI-shaped red of verbatim case 2 (`agent.wait` → `status: "error"`)**
**reproduced only at the composite (2/5 stripe runs and 1/10 bare-pair runs, CI-shaped), never at upstream (0/5 stripe, 0/10 pair5,**
**0/3 logged) and never in the 6 logged composite runs** — too few upstream reds of that exact case to call it COMPOSITE on the case alone, and the
mechanism behind it is shared:

1. First-turn failure family (a fresh gateway's first `main` turn ends in `AggregateError: SQLite worker failure and cleanup failed`
   ≈1–2 s after boot, with the agent store reported `schema-missing` at that instant; the parent run's `agent.wait` then answers
   `status: "error"`, or a test waiting for a spawn hangs to its timeout). Composite: verbatim case 2 in CI (5.1 s) and in stripe runs
   01 and 03 and bare-pair run 03 (6–7 s, CI's shape); settle-turnover first-turn hangs in stripe 03, logged 02 and 04, bare-pair 01;
   yield-wait-scope in stripe 01 and logged 05. Upstream: settle-turnover "model error" first-turn hang in stripe run 04. Every file on the path is byte-identical
   at `7e596ee0`, and the logged upstream stripe run 01 caught the identical record at upstream (`AggregateError: SQLite worker
   failure and cleanup failed`, 872 ms turn, agent store `schema-missing` 20 ms later). The exact inner errors are not logged at any
   level (named gap below).
2. History-read refusal (`chat.history` → `UNAVAILABLE` "session run changed while reading history", retried once, then refused;
   `vi.waitUntil` rethrows). Composite: pair5 run 01 (case 2), stripe run 04 (case 1). Upstream: pair5 run 04 (case 1).

Counts (every run: 2 concurrent vitest fork workers in the sampler, every Node process v26.12.1, zero Bun, `memory.max`
34359738368 and `cpu.max 400000 100000` in the run's cgroup, CI's file set and dispatch order; stripe = 14 files / 49 tests as CI,
pair5 = 5 files / 9 tests):

| series | SHA | runs | red runs | verbatim case 2 red (CI's shape) | other reds |
| --- | --- | --- | --- | --- | --- |
| pair5 | abd870c5 | 10 | 1 | 0 | case 2 via history refusal ×1 |
| stripe7 (CI env) | abd870c5 | 5 | 3 | **2** (runs 01, 03) | yield-wait-scope spawn timeout ×1; settle-turnover first-turn hang + cascade ×1; case 1 via history refusal ×1 |
| stripe7 (file log) | abd870c5 | 6 | 3 | 0 | settle-turnover first-turn hang ×2 (one with cascade); yield-wait-scope spawn timeout ×1 |
| pair2 (bare pair) | abd870c5 | 10 | 2 | **1** (run 03, 5957 ms) | settle-turnover first-turn hang + cascade ×1 (sibling worker idle) |
| stripe7 (CI env) | 7e596ee0 | 5 | 1 | 0 | settle-turnover first-turn hang ×1 |
| stripe7 (file log) | 7e596ee0 | 3 | 1 | 0 | settle-turnover first-turn hang + cascade ×1 (AggregateError logged) |
| pair5 | 7e596ee0 | 10 | 1 | 0 | case 1 via history refusal ×1 |

What distinguishes the CI red is not the interleaving: durations are the same at both SHAs, and the overlap partner is drift. The
only lead specific to verbatim case 2 is that its failing instances (CI, composite stripe 01 and 03, the first lane's one-worker
whole-bundle replay) all ran after many gateways had booted and closed in the same worker process (`isolate: false`), whereas
the file alone is green; the first-turn failure needs no second worker (first lane's one-worker red) but the two-worker
stripe reproduces it about one run in two at the composite and about one in five at upstream.

Idle-sibling observation (bare pair, composite, run 01): settle-turnover case 3 ("explicit stop") hung at its first ROOT turn
starting at 121.0 s, after the verbatim file had finished at 116.2 s, so the second worker was idle; case 4 then cascaded. The
first-turn failure therefore needs neither a concurrent sibling nor the stripe's preceding files in the same process (two
settle-turnover cases had just passed in that worker), consistent with the first lane's one-worker red.

Instrumentation that would settle the cause (none applied here, test runs only): (a) log the AggregateError's `errors` (worker
failure + cleanup failure) where `message processed … outcome=error` is emitted (`src/logging/diagnostic.ts:381-389`) or in
`withSqliteWorkerCleanupFailure`; (b) have the test print the `agent.wait` result's `summary`/`error` fields before asserting
`status` (the four-property object already carries them: `chat-send-dispatch-errors.ts:486-510`); (c) record agent-store
readiness (`schema-missing` → ready) relative to `startupSettled` for each test gateway; (d) `OPENCLAW_TEST_FILE_LOG=1` in CI for
the gateway-server stripes, which costs nothing measurable here (logged runs took 322–393 s vs 323–490 s unlogged).

## Pushed heads

| when (UTC) | SHA | content |
| --- | --- | --- |
| 2026-12-04T03:24Z | `4629cb7f0c74d7b4e07d68c8df9dba0b1f51de1f` | tooling, group plans, pair5 run 01 |
| 2026-12-04T04:12Z | `414ac8f504dfc8daa5d4ec71da71a76165a9c106` | stripe7 runs 01–05, tooling (the intended pair5-series commit before it never happened: add chain aborted on gitignored output.md) |
| 2026-12-04T04:40Z | `8c0e9c1d762d634c92cb3a0a47e36c651b4cf267` | pair5 runs 02–10, composite file list, upstream link log, logged stripe runs 01–03, output.md |
| 2026-12-04T04:57Z | `8a7ec038bba3a37dff382f040379d652d8f1b58c` | logged stripe runs 04–06, mechanism write-up, upstream controls driver |
| 2026-12-04T05:08Z | `2a0edb3cc17b1501f1ef8627ff53fdacedda6f0f` | upstream stripe run 01, vendored isolation wrapper, incident rows |
| 2026-12-04T05:46Z | `ccafc373c674f70a4cc8c08a174f33cf958abcac` | upstream stripe runs 02–05, upstream pair5 runs 01–07 |
| 2026-12-04T06:00Z | `19c7508538d441b1a04524d7b102b6cf531db740` | upstream pair5 runs 08–10, logged upstream stripe run 01, classification |
| final | see `git log -1` on the branch | logged upstream runs 02–03, bare pair ×10, this file |

