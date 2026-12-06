# output.md — lane `classify-f5bf3e1c-new`

Classify the 1 new red and the 1 changed signature of candidate run 47583451078 (product f5bf3e1c, workflow 844e500c). Source, logs and local focused tests only. No dispatch, rerun, merge or deploy. `src/skills/**` untouched.

## Verdicts

| # | file (shard) | 🌻 class | cause class | implicates #1598/#1599 or composite code? |
| --- | --- | --- | --- | --- |
| 1 | `src/agents/subagents/registry/subagent-registry-lifecycle.test.ts` (compact-large-16 / `core-runtime-infra-storage-state-hosted-28`) | **not reproduced** (0/18 red at f5bf3e1c, 0/18 at 16d33a13, 0/18 at 7e596ee0 focused; 0/3 in the exact 64-file sub-shard replay, CI count 772 matched) | **timing margin, single sample**: fixed 1 s `vi.waitFor` budget vs a case that takes 612–882 ms on the composites (211–270 ms upstream), on a pod that ran the same 64-file sub-shard 41 % slower than the prior run | **#1598/#1599: no** (not on the path; 16d33a13 and f5bf3e1c time identically). **Composite code: yes, as the margin**, not as a defect: the fork's continuation guards run before the `deleteCleanupDispatchedAt` stamp (see §1). Same test passed at 16d33a13 on the prior run's pod in 668 ms. |
| 2 | `src/plugins/plugin-generation-artifact.native-reference.test.ts` (agentic-plugins) | **shared** (CI-ENV; byte-identical product+test at all 3 SHAs; green 54/54 locally) | **pod filesystem**: `/dev/shm` is 64 MiB, below the 512 MiB capture floor → capture refused → companion falls back to the fixture's device → `st_dev` mismatch at `:345` | **no**. The "changed signature" is the failset normalizer (`\d{5,}` → `<NUM>`) not masking this pod's two-digit device numbers (38/97 vs 66306/1048603). Same assertion, same line, same refusal line in both runs. |

## Mechanisms (static, before controls)

### 1. `subagent-registry-lifecycle.test.ts` — new red (compact-large-16, sub-shard core-runtime-infra-storage-state-hosted-28, X64 pod 20 cpu / 62 GB, Node v26.12.1, 4 vitest workers)
- Assertion: `src/agents/subagents/registry/subagent-registry-lifecycle.test.ts:1577:65` — `expect(readLifecycleRun(entry).deleteCleanupDispatchedAt).toBeTypeOf("number")` inside `waitForLifecycleState` = `vi.waitFor(assertion, { interval: 1 })` (default timeout 1000 ms, vitest 5.0.5). Test wall 1026 ms = the 1 s budget expired. Single sample: compact bundles get no confirm-determinism rerun (bootstrap `tools/openclaw-local-ci-runner.sh` CONFIRM_DETERMINISM branch).
- Prior run 47289609667 (16d33a13), identical sub-shard (same selector `core-runtime-infra-storage-state#selector-1855-718a3c4beb8f#generation-02228218ea7b#part-28-of-31#include-64-df05dd4ae349`): same test passed in 668 ms; sub-shard 212.5 s on a 32-cpu/187 GB x86_64 node. New run: sub-shard 299 s (+41 %), gnu-time user CPU 3115 s → 4521 s (+45 %) for the same 64 files, on a 20-cpu/62 GB node. Siblings in the same file also ~1.5–1.7× slower (209→353 ms, 232→348 ms).
- Product path to the stamp (fork vs upstream): upstream 7e596ee0 commits `deleteCleanupDispatchedAt` *before* `deleteSubagentSessionForCleanup`; the fork (continuation) moved it into `onBeforeDispatch`, which runs *after* `runCleanupContinuationGuards` (4 dynamic imports + `hasLiveContinuationCustody`, `countActiveDescendantRuns`, `failStagedPostCompactionDelegatesForCleanup`, `loadSubagentSessionEntry` — durable reads), and `completeCleanupBookkeeping` awaits `hasLiveContinuationCustody` too (`git diff 7e596ee0 16d33a13 -- subagent-registry-lifecycle-announce-cleanup.ts subagent-registry-lifecycle-bookkeeping.ts subagent-session-cleanup.ts`).
- #1598/#1599 (16d33a13→f5bf3e1c) touch `src/tui/*pty*`, `src/state/openclaw-agent-db-lease-rows.ts` (+test) and a test-lines allocation only. `clearAgentDatabaseLeaseVerifications` runs only on an agent-DB lease release without a confirmed close, and the change narrows revocation only when the released file is already gone; nothing on the delete-cleanup path calls it.

### 2. `plugin-generation-artifact.native-reference.test.ts` — changed signature (agentic-plugins, X64 hosted pod 16 cpu / 62 GB)
- Assertion: `src/plugins/plugin-generation-artifact.native-reference.test.ts:345:41` — `expect(fs.statSync(captured).dev).toBe(fs.statSync(captureState).dev)`; `expected 38 to be 97`. Prior run: `expected 66306 to be 1048603` at the same line. Both are raw `st_dev` numbers; `tools/failset.py` normalizes only `\d{5,}` → `<NUM>`, so the two-digit anonymous device numbers of this pod escaped normalization. The "changed signature" is a comparer artifact; the assertion and line are identical.
- Mechanism (same pod log, line 2459): `Plugin source capture refused: 67104768 bytes available at /dev/shm/openclaw-native-state-…/tmp/plugin-captures/…; at least 512 MiB required` (`src/plugins/plugin-source-capture-path.ts:44`). The pod's `/dev/shm` is 64 MiB; the capture falls back and the companion lands on the fixture's device. Identical refusal line in the prior run's ARM64 pod. Deterministic on the pod: the confirm-determinism rerun of the file alone failed the same case (1 failed | 10 passed). Memory already records this family (modeb-arc-env-reds, 11-09).
- Product files `src/plugins/plugin-generation-artifact*.ts`, `plugin-source-capture*.ts`, `plugin-native*.ts`, `src/test-utils/openclaw-test-state.ts` are byte-identical 7e596ee0 == 16d33a13 == f5bf3e1c; the test is byte-identical too.

## Byte identity

| path | 7e596ee0 | 16d33a13 | f5bf3e1c |
| --- | --- | --- | --- |
| `src/agents/subagents/registry/subagent-registry-lifecycle.test.ts` | blob `72c34eab` | same | same |
| `src/plugins/plugin-generation-artifact.native-reference.test.ts` | blob `7f234895` | same | same |
| native-reference product (`plugin-generation-artifact*.ts`, `plugin-source-capture*.ts`, `plugin-native*.ts`, `src/test-utils/openclaw-test-state.ts`) | — | identical to 7e596ee0 (`git diff --stat` empty) | identical |
| lifecycle product path | upstream | fork delta: `subagent-registry-lifecycle-announce-cleanup.ts` (+19/−10), `-bookkeeping.ts` (+11/−1), `-wake.ts` (+4/−2), `subagent-session-cleanup.ts` (+162/−2) | identical to 16d33a13 (`git diff 16d33a13 f5bf3e1c -- src/agents/subagents src/config/sessions` empty) |
| 16d33a13 → f5bf3e1c whole delta | — | — | `src/tui/tui-pty-harness.e2e.test.ts`, `src/tui/tui-pty-test-support.ts`, `src/tui/tui-reset-transition-pty.e2e.test.ts`, `src/state/openclaw-agent-db-lease-rows.ts`, `src/state/openclaw-agent-db-lease.test.ts`, `config/test-lines-allocations/tui-pty-offline-fixture.txt` |

## Focused controls (local, ronan aarch64, Node v26.12.1 + tsx, `OPENCLAW_VITEST_RUNTIME=node`, umask 022, `--maxWorkers=1`, `systemd-run --user --scope -p CPUQuota=200%`)

Three streams (one per SHA, each in its own checkout with the exact-lock dependency tree) ran concurrently so every SHA saw the same host load; within a stream: iter 1..9 × {CI=true, no CI} × {lifecycle, nativeref}. Raw per-run logs: `/tmp/classify-f5bf3e1c-evidence.E3qv08/controls/<test>/NN-<sha>-<mode>.log` (left in place); summary lines in `lane-evidence/classify-f5bf3e1c-new/controls/focused-results.log`.

| test | sha | mode | runs | green | red | target-case ms min/median/max | 1-min loadavg before→after (min–max) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| lifecycle | f5bf3e1c | CI=true | 9 | 9 | 0 | 616/681/749 | 0.97–6.82 |
| lifecycle | f5bf3e1c | no CI | 9 | 9 | 0 | 648/665/865 | 4.61–8.05 |
| lifecycle | 16d33a13 | CI=true | 9 | 9 | 0 | 612/680/876 | 0.97–8.42 |
| lifecycle | 16d33a13 | no CI | 9 | 9 | 0 | 663/708/882 | 5.12–7.24 |
| lifecycle | 7e596ee0 | CI=true | 9 | 9 | 0 | 217/237/270 | 0.97–7.81 |
| lifecycle | 7e596ee0 | no CI | 9 | 9 | 0 | 211/223/240 | 4.49–7.61 |
| nativeref | f5bf3e1c | CI=true | 9 | 9 | 0 | 18/20/26 | 4.51–8.05 |
| nativeref | f5bf3e1c | no CI | 9 | 9 | 0 | 16/18/20 | 4.82–7.14 |
| nativeref | 16d33a13 | CI=true | 9 | 9 | 0 | 16/19/29 | 4.58–8.42 |
| nativeref | 16d33a13 | no CI | 9 | 9 | 0 | 18/21/27 | 5.22–6.50 |
| nativeref | 7e596ee0 | CI=true | 9 | 9 | 0 | 16/19/25 | 4.49–7.81 |
| nativeref | 7e596ee0 | no CI | 9 | 9 | 0 | 16/19/21 | 5.21–6.60 |

Totals per run: lifecycle file 198 passed (198) every time (66 runs incl. 2 probes); native-reference file 11 passed (11) every time (56 runs). No run red, no rc ≠ 0.

Reading: the target lifecycle case costs ~2.9× more wall time on either composite than upstream (median 665–708 ms vs 223–237 ms) while the budget is 1000 ms fixed. CI's prior pod did it in 668 ms; this run's pod, 41 % slower on the same sub-shard, crossed 1000 ms once. 16d33a13 and f5bf3e1c are indistinguishable (612–882 vs 616–865 ms), which is the empirical half of "#1599 not implicated".

## Sub-shard replays (CI=true, 1 worker, each SHA in its own checkout, three concurrent)

All six replays used the batch runner's env (`OPENCLAW_CI_TEST_RUNTIME_POLICY=node`, `RUNNER_ENVIRONMENT=github-hosted`, `FROZEN_TARGET=false`, `NODE_OPTIONS=--max-old-space-size=8192`, `CI=true`, Node v26.12.1) with `OPENCLAW_VITEST_MAX_WORKERS=1` (CI: 4). The compact-large-16 group went through the target's own `scripts/ci-run-node-test-shard.mts` with the exact `planner-matrix.json` group (`core-runtime-infra-storage-state#selector-1855-718a3c4beb8f#generation-02228218ea7b#part-28-of-31#include-64-df05dd4ae349`, the same selector CI printed); the agentic-plugins shard is the whole `vitest.plugins.config.ts`.

| replay | SHA | files / tests | result | target case |
| --- | --- | --- | --- | --- |
| compact-large-16 group (storage-state-hosted-28) | f5bf3e1c | 63 passed, 1 skipped (64) / **760 passed, 12 skipped (772)** = CI's count exactly | rc 0, no × row, 866 s | lifecycle target ✓ 617 ms |
| same | 16d33a13 | 64 / 772 (= CI) | rc 0, no × row, 856 s | ✓ 658 ms |
| same | 7e596ee0 | 59 / 724 (5 fork-only files absent upstream) | rc 0, no × row, 769 s | ✓ 234 ms |
| agentic-plugins (whole shard) | f5bf3e1c | 517 files / 5885 tests | rc 1: `effective-plugin-ids.setup.test.ts` ×2 (red in CI too, among the "same 33"); native-reference file 11/11 ✓ | native target ✓ 17 ms |
| same | 16d33a13 | 517 / 5885 | rc 1: `effective-plugin-ids.setup` ×2 (as CI) + `doctor-contract-artifact.test.ts` "keeps the selected bytes consistent…" 60 s timeout (local load; CI passed it in 15.3 s) | ✓ 25 ms |
| same | 7e596ee0 | 518 / 5890 | rc 1: `effective-plugin-ids.setup` ×2 + `doctor-contract-artifact` 60 s timeout (same as 16d33a13) | ✓ 18 ms |

The two non-target reds of the plugins replays are outside this lane: `effective-plugin-ids.setup` is red at upstream, both composites and in CI (carried, unchanged); the `doctor-contract-artifact` 60 s timeout appeared only while three whole-shard replays shared the host (1-min loadavg 3.5–5.3) and not at f5bf3e1c, so it is local load, not a candidate finding. Summaries: `lane-evidence/classify-f5bf3e1c-new/controls/subshard-*.summary.txt`; raw logs `/tmp/classify-f5bf3e1c-evidence.E3qv08/controls/subshard-*.log`.

## What this lane did not do
- No dispatch, rerun, merge, deploy. No edits under `src/skills/**`. No product or test edits.
- Local controls run 1 worker; CI's compact-large-16 ran 4 workers on an 8-cpu share (`bundle-resources.json`). Local load was logged instead (table), not emulated.
- The f5bf3e1c checkout for the replay is the lane branch (f5bf3e1c + `lane-evidence/` commits only; `src/` identical).

## Named refs
See `lane-evidence/classify-f5bf3e1c-new/REFS.md`.

## Commands
```
# dependency tree (exact lock 15febdc4ab511c01…, no pnpm install)
unlink node_modules && cp -al WORKTREES/cont-v9-sentinel/node_modules node_modules  # + 206 nested cp -al
# one focused control
systemd-run --user --scope -p CPUQuota=200% -- env CI=true OPENCLAW_VITEST_RUNTIME=node node scripts/run-vitest.mjs run --config test/vitest/vitest.infra.config.ts --maxWorkers=1 src/agents/subagents/registry/subagent-registry-lifecycle.test.ts
systemd-run --user --scope -p CPUQuota=200% -- env CI=true OPENCLAW_VITEST_RUNTIME=node node scripts/run-vitest.mjs run --config test/vitest/vitest.plugins.config.ts --maxWorkers=1 src/plugins/plugin-generation-artifact.native-reference.test.ts
# sub-shard replay (exact group from routing-plan/planner-matrix.json)
OPENCLAW_NODE_TEST_GROUPS_JSON="[<group>]" OPENCLAW_NODE_TEST_PLAN_CONCURRENCY=1 OPENCLAW_VITEST_MAX_WORKERS=1 OPENCLAW_TEST_PROJECTS_PARALLEL=1 OPENCLAW_CI_TEST_RUNTIME_POLICY=node RUNNER_ENVIRONMENT=github-hosted FROZEN_TARGET=false CI=true node --import tsx scripts/ci-run-node-test-shard.mts
```
Scripts: `lane-evidence/classify-f5bf3e1c-new/controls/{run-control.sh,run-streams.sh,replay-subshard.sh,run-replays.sh}`.

## CI path
`ci: focused-only` — this lane dispatched nothing. The run it classifies is Mode-B 47583451078 (product `f5bf3e1c1897d26673ff1bf0812c24a076ccf2ed`, workflow headSha `844e500c3ea3abdaca913a2bbbbc49f84b496c8f`); comparison at openclaw-bootstrap `codeagent/modeb-cand-f5bf3e1c` @ `1957dd534305587bef02436bf8bfb4ec687ddf6b`.
