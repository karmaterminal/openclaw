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
| CI / workflow ref | Mode-B run 47101179775, batch `hosted-batch-013`, bundle `compact-large-38` | workflow headSha: see Mode-B archive `routing-receipt.json` | evidence copy under `/home/figs/scribe-archives/evidence-20261203-modeb-47101179775/batch-013-cl38/` |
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
→ live-gateway isolation wrapper (private `/tmp/openclaw`, hidden systemd/dbus) → `run-group-inner.sh` (CI env mirror:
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
`/home/figs/.nvm/versions/node/v26.12.1/bin/node`, zero Bun lines; 14 files, 49 tests = CI's count; the first-appearance file
order equals CI's `ci-stripe7-test-order.tsv` order in all five runs):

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

## Pushed heads

| when (UTC) | SHA | content |
| --- | --- | --- |
| 2026-12-04T03:24Z | `4629cb7f0c74d7b4e07d68c8df9dba0b1f51de1f` | tooling, group plans, pair5 run 01 |
| 2026-12-04T03:44Z | `414ac8f504dfc8daa5d4ec71da71a76165a9c106` (preceded by the pair5 series commit) | pair5 runs 02–10, upstream worktree deps, stripe7 runs 01–05 |

