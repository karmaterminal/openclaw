# attr-47289609667-custody: attribution of the compact-large-15 custody reds in Mode-B run 47289609667

Evidence-only lane for 🌊's GATES call on composite `16d33a13897316d4cb92949901f57079fbb988f3`. No product change, no
PR, no Mode-B dispatch, no deploy. All evidence under `lane-evidence/attr-47289609667-custody/`.

## Verdict

**CARRIED** (not cleared). The three reds are one pre-existing timing race in these fork-only test fixtures that is
present, byte-identical, at the fork base `151019db`, at the previous composite `abd870c5` and at `16d33a13`:

- the identical assertion (`expect(successfulAborts).toEqual([<runId>])` → `[]` after `restartFrom()` + sweeps) reds in
  isolation (one worker, CI inputs) at **all three SHAs**: spawn-acceptance 5/9 at 16d33a13, 6/9 at abd870c5, 5/7 at
  151019db; launch-dispatch 2/9, 1/9, 1/7 (§4-§5), including CI's exact T3 at abd870c5 and 151019db and CI's exact T11
  at abd870c5;
- CI itself had the same T10 red at the fork base (run `46491089202`, `compact-large-18`, same assertion and line);
- the composite delta `abd870c5..16d33a13` touches nothing on the path (`git diff --stat` empty over the code under
  test and the harness; #1597's removed drain-signal listener is not reached by these fixtures and the instrumented runs
  show 0 drain-aborted sweeps) (§2);
- the mechanism is pinned by instrumentation (§6): `activateSubagentRegistry` schedules a 0 ms sweeper tick; when it
  enters `sweepOnce` first, every `testing.sweepOnceForTests()` the test issues returns at the single-flight guard
  (`subagent-registry-sweeper.ts:167-169`) and the abort lands after the assertion. CI's 4-fork contention (the file was
  the 2nd to start in the sub-run) makes the losing order likelier, which is why the batch reds cluster there, but one
  worker on an otherwise loaded host reproduces it too.

Not COMPOSITE: no cause exists in the delta, and abd870c5 reds the same way. Not BATCH-ONLY: isolation is red. Not
CI-ENV: all CI inputs were matched and proven inside the workers, and the reds reproduce locally. The shard-replay pair
asymmetry (§7: full-bundle pairs 2/2 red at 16d33a13, 0/2 at abd870c5; group-only ABBAAB 3/3 vs 2/3, with CI's T11 red at abd870c5 too) is load-confounded (every 16d33a13 window carried higher host load) and does not survive the isolation evidence or the byte identity.
A repair belongs to the fixture/sweeper owner (make `sweepOnceForTests` join an in-flight pass, or have the restart
fixture await the activation tick); it is outside this evidence-only lane.

## Named refs

See `lane-evidence/attr-47289609667-custody/trace/named-refs.md` (product 16d33a13 read-only; this branch's tree outside
`lane-evidence/` is identical to 16d33a13; workflow `844e500c3ea3abdaca913a2bbbbc49f84b496c8f`; presentation and
docs/proof refs N/A).

## 1. The three CI errors (job `144895049913`, batch `local-batch-059`, sub-run `agentic-agents-support-hosted-6`, 4 forks)

Artifact `openclaw-local-ci-batch-local-batch-059-16d33a138973`, downloaded to `/tmp/attr-47289609667-custody-artifact.55wojh/`
(left in place); excerpts in `ci/`. Shard totals: `2820 passed / 3 failed` (2823), rc 1; the agents-support sub-run:
`Test Files 2 failed | 57 passed | 1 skipped (60)`, `Tests 3 failed | 620 passed | 12 skipped (635)`, 112.88 s.

| test | assertion | at | CI time |
| --- | --- | --- | --- |
| launch-dispatch `T11: a dispatched launch whose start, custody and abort all fail is never relaunched` | `AssertionError: expected [] to deeply equal [ 'run-launch-dispatch' ]` | `subagent-registry.launch-dispatch-custody.test.ts:204:28` (`expect(successfulAborts).toEqual([runId])`) | 1731 ms |
| spawn-acceptance `T3: a crash after registration and before confirmation fails closed on restart` | `AssertionError: expected [] to deeply equal [ 'run-acceptance' ]` | `subagent-registry.spawn-acceptance-custody.test.ts:349:30` | 1559 ms |
| spawn-acceptance `T10: a restored armed row whose conversion and abort fail stays fenced` | `AssertionError: expected [] to deeply equal [ 'run-acceptance' ]` | `subagent-registry.spawn-acceptance-custody.test.ts:666:30` | 160 ms |

Full blocks with stacks: `ci/run-47289609667-compact-large-15-failed-tests-excerpt.txt`. The spawn-acceptance file was
the 2nd file to start in the sub-run, launch-dispatch the 24th (`ci/agents-support-hosted-6-file-order-first-appearance.txt`).

## 2. Path trace and composite-delta overlap

`trace/path-trace.md` (direct source; GitNexus 1.6.5 had no fresh index for 16d33a13, `trace/gitnexus-tooling.txt`).

- All three assertions sit after `restartFrom()` + two `testing.sweepOnceForTests()` and wait for the sweeper's one
  abort attempt: `activateSubagentRegistry` (`src/agents/subagents/registry/subagent-registry.ts:557-571`) →
  `scheduleSubagentRegistrySweep({ delayMs: 0 })` (:569) → `runTick` → `sweepOnce`
  (`subagent-registry-sweeper.ts:166-337`; single-flight guard at :167-169, one custody candidate per pass at
  :316-329) → `reconcileAcceptedSpawnRollback` (`subagent-registry-sweep-accepted.ts:33-150`, abort attempt :98-107) →
  `terminateAcceptedCollectorRun` (`spawn/subagent-spawn-cleanup.ts:290-335`) → mocked `chat.abort`.
- **Composite delta `abd870c5..16d33a13` on that path: none.** `git diff --stat` over `src/agents/subagents`,
  `src/agents/spawn-pipeline.ts`, `src/process/gateway-work-admission*.ts`, `src/state`, `test/non-isolated-runner.ts`,
  `test/setup.ts`, `test/vitest`, `test/helpers` is empty; per-file blob ids of the two tests, the sweeper, the
  accepted-sweep module, the registry, the run manager, the spawn pipeline/cleanup/collector, the admission modules,
  the runner and the two vitest configs are identical at 151019db, abd870c5 and 16d33a13 (`trace/path-identity-across-shas.txt`).
- #1597 (`489814b6`, removes `bindSessionControllerMailboxRestartDrain`): the changed `session-controller.mailbox*.ts`
  modules are transitively *loaded* by the tests' module graph, but the removed function's only call site at abd870c5
  was `session-controller.mailbox.ts:291` inside `reserveOrJoinSessionControllerSource`, reached only when a
  session-controller source is reserved. `restartFrom()` never marks the Gateway draining and never reserves a source;
  the removed code only subscribed a listener on the drain signal and never touched the sweeper or the admission
  singleton. The instrumented runs below record **0** drain-aborted sweeps. It does not change the restart/restore
  behaviour these tests exercise.
- #1595 (`7280bb3d`) and the DTS ratchet commit touch `src/auto-reply/**` tests (not in the `agents-support` project) and
  a `scripts/lib` constant.

## 3. Runtime proof (inside a test worker, `probe/`)

A one-case probe test (`probe/attr-runtime-probe.test.ts.txt`, placed untracked under `src/agents/subagents/registry/`,
routed by openclaw's planner to `vitest.agents-support.config.ts`, removed afterwards; trees clean) recorded for each of
the three worktrees: `execPath=~/.nvm/versions/node/v26.12.1/bin/node`, `version=v26.12.1`, `process.versions.bun=null`,
`umask=0022`, `NO_COLOR=1`, `FORCE_COLOR` unset, `OPENCLAW_VITEST_RUNTIME=node`, cgroup `run-uNNNNNN.scope` with
`memory.max=34359738368` and `cpu.max=200000 100000` (`systemd-run --user --scope -p CPUQuota=200% -p MemoryMax=32G`),
forks-pool execArgv incl. `--no-maglev --no-concurrent-sparkplug`. CI job: `node-version: 26.12.1`,
`OPENCLAW_CI_NODE_VERSION: 26.12.1`, pod 8 cpu / 32 GiB, `workers=4` (`ci/*bundle-resources.json`).

Deps: the dispatcher's `node_modules` symlink (→ `source/openclaw`, lock blob `09f3aa93…`, mismatched) was unlinked;
`oc-focused --link-deps-from WORKTREES/cont-v9-sentinel` hardlinked (`cp -al`, 207 dirs) the exact-lock tree
(`pnpm-lock.yaml` sha256 `15febdc4ab51…`, blob `f180339c` at all three SHAs) into each worktree. No `pnpm install`, no
raw vitest. Control worktrees: `/tmp/attr-47289609667-custody-scratch.KEAE1u/{abd870c5,151019db}` (detached, left in
place); the composite ran in this worktree.

## 4. Focused controls (`oc-focused`, one worker, CI inputs; logs `controls/focused/*.log`, `controls/focused/summary.txt`, tally `controls/focused/tally.txt`)

Block order (all composite runs, then abd870c5, then 151019db), 10:59-11:20Z. Host load during this block: 4-8 on 20
cpus (`controls/loadavg-timeline.txt`); the same host was running Mode-B hosted batches of run 47289609667, and the
instrumented diagnostic (§6) ran concurrently with the first abd870c5 runs.

| worktree | file | runs | PASS | RED (cases) | other |
| --- | --- | --- | --- | --- | --- |
| 16d33a13 | spawn-acceptance | 5 | 3 | 2 (T16 restart=true ×2, `:797`) | |
| 16d33a13 | launch-dispatch | 5 | 3 | 2 (T14 not-landed ×2, `:258`) | |
| abd870c5 | spawn-acceptance | 5 | 0 | 4 (T2, T3 `:349`, T13 not-landed `:715`, T15 landed ×2, T16 restart=true ×2) | 1 RUN-BROKEN: 22/22 cases passed, teardown `agent database custody failed` (`controls/notes.md`) |
| abd870c5 | launch-dispatch | 5 | 5 | 0 | |
| 151019db | spawn-acceptance | 3 | 1 | 2 (T3 `:349`, T16 restart=true `:797`) | |
| 151019db | launch-dispatch | 3 | 3 | 0 | |

Every RED above is the identical assertion `expected [] to deeply equal [ '<runId>' ]` at an `expect(successfulAborts)`
after `restartFrom()` + sweeps; CI's exact T3 reproduced at abd870c5 and 151019db.

## 5. Interleaved SHA round-robin (load-controlled comparison; `controls/interleaved/*.log`, `summary.txt`, `tally.txt`)

Four rounds of (16d33a13, abd870c5, 151019db) × (spawn-acceptance, launch-dispatch), one at a time, 11:21-11:34Z, with
host loadavg logged at each run's start/end (2.2-6.7):

| file | 16d33a13 | abd870c5 | 151019db |
| --- | --- | --- | --- |
| spawn-acceptance | RED 3/4 (T2 ×2, T13 not-landed, T15 landed, T16 restart=true) | RED 2/4 (T2, T15 landed) | RED 3/4 (T2 ×2, T16 restart=true) |
| launch-dispatch | RED 0/4 | RED 1/4 (**T11**, CI's case) | RED 1/4 (T14 not-landed) |

Same assertion in every red. No SHA is distinguishable; the fork base reds as often as the composite. Combined with
§4: spawn-acceptance RED at 16d33a13 5/9, abd870c5 6/9 (+1 RUN-BROKEN), 151019db 5/7; launch-dispatch RED at
16d33a13 2/9, abd870c5 1/9, 151019db 1/7.

## 6. Instrumented diagnostic (not a control; `diag/README.md`, `trace/diag-instrumentation.patch`)

A fourth scratch worktree at 16d33a13 with six `console.warn` tags (no logic change) on `sweepOnce` START/END/SKIPPED/
ABORTED-BY-DRAIN, `runTick` entry and the abort attempt. First spawn-acceptance run: RED on **T3** (CI's test) and T16;
third launch-dispatch run: RED on **T11** (CI's test). In every failed case the tag order is: background tick
(`delayMs: 0` from `activateSubagentRegistry`) enters `sweepOnce` → the test's own `sweepOnceForTests()` calls all log
`SKIPPED: another pass in flight` (two in T3/T11, three in T16) → the abort attempt lands 12-600 ms later, after the
assertion read `[]`. In the passing twin (T2 in the same run) the test's own pass did the abort. `ABORTED-BY-DRAIN`
count: 0 in both runs. Mechanism: the fixture's explicit sweeps are swallowed by the sweeper's single-flight guard
(`subagent-registry-sweeper.ts:167-169`) whenever the activation tick wins the race; which side wins depends on
timer/IO scheduling, not on the SHA.

## 7. Shard replay: the whole `compact-large-15` bundle through `scripts/ci-run-node-test-shard.mts` (`controls/shard/`)

Driver `controls/run-shard.sh`: the shard's four groups from the run's routing plan (`ci/groups-compact-large-15.json`),
`OPENCLAW_NODE_TEST_PLAN_CONCURRENCY=1`, `OPENCLAW_VITEST_MAX_WORKERS=4` (CI `workers=4`; group 1 carries its own
`OPENCLAW_VITEST_MAX_WORKERS=2` as in CI), `OPENCLAW_TEST_PROJECTS_PARALLEL=1`, `OPENCLAW_CI_TEST_RUNTIME_POLICY=node`,
`OPENCLAW_VITEST_RUNTIME=node`, `RUNNER_ENVIRONMENT=github-hosted`, `FROZEN_TARGET=false`, `CI=true`,
`NODE_OPTIONS=--max-old-space-size=8192`, `NO_COLOR=1`, umask 022, Node 26.12.1, inside the 32G/200% scope. Four workers
is CI's own input for this bundle (kept to reproduce the contention; each SHA has its own tree).

| run | head | window (UTC) | loadavg start → end | rc | totals | agents-support | reds |
| --- | --- | --- | --- | --- | --- | --- | --- |
| round 1, 16d33a13 | this branch (`11a38759`, tree = 16d33a13 outside `lane-evidence/`) | 11:33 → 12:14 | 2.35 → 8.85 (window min 1.98 / mean 6.82 / max 11.99) | 1 | 2821 passed / 2 failed = 2823 | `2 failed \| 621 passed \| 12 skipped (635)` | spawn-acceptance **T3** (5690 ms) and **T10** (804 ms): CI's exact cases, same assertion (`controls/shard/16d33a13-failed-tests-excerpt.txt`) |
| round 1, abd870c5 | `abd870c5` | 12:14 → 12:53 | 8.85 → 1.60 (window min 0.55 / mean 5.02 / max 11.93) | 0 | 2823 passed / 0 failed | `623 passed \| 12 skipped (635)` | none |
| round 2, abd870c5 (reverse order) | `abd870c5` | 12:54 → 13:32 | 0.85 → 3.75 (window min 0.33 / mean 3.80 / max 10.62) | 0 | 2823 passed / 0 failed | `623 passed \| 12 skipped (635)` | none |
| round 2, 16d33a13 | this branch (`d118ad90`, tree = 16d33a13) | 13:32 → 14:12 | 3.75 → 8.51 (window min 1.80 / mean 5.60 / max 17.75) | 1 | 2822 passed / 1 failed = 2823 | `1 failed \| 622 passed \| 12 skipped (635)` | spawn-acceptance **T2** (`:332`, same assertion; `controls/shard/16d33a13-r2-failed-tests-excerpt.txt`) |

### 7b. The agents-support group alone (60 files, 4 forks, CI env), ABBAAB order (`controls/shard/as-*`)

The batch condition SHA-vs-SHA with the two composites alternated, 14:13-14:46Z, about 5.5 min per run:

| order | SHA | loadavg start → end | agents-support | reds (all `expect(successfulAborts)` unless noted) |
| --- | --- | --- | --- | --- |
| 1 | 16d33a13 | 6.97 → 11.34 | `3 failed \| 620 passed \| 12 skipped (635)` | spawn-acceptance T2, **T10**; plus one different-class red, `subagent-reset.continuation-retention.test.ts:467` (`expected undefined to be defined`, not a custody case, not in CI; `as-16d33a13-1-failed-tests-excerpt.txt`) |
| 2 | abd870c5 | 11.34 → 5.21 | `1 failed \| 622 passed` | spawn-acceptance T16 restart=true |
| 3 | abd870c5 | 5.21 → 4.30 | `623 passed` | none |
| 4 | 16d33a13 | 4.30 → 7.83 | `2 failed \| 621 passed` | spawn-acceptance T2; launch-dispatch **T11** |
| 5 | 16d33a13 | 7.83 → 3.50 | `1 failed \| 622 passed` | launch-dispatch **T11** |
| 6 | abd870c5 | 3.50 → 3.59 | `1 failed \| 622 passed` | launch-dispatch **T11** |

Custody-signature reds in the batch condition: 16d33a13 3/3 runs, abd870c5 2/3 runs; CI's exact T10 and T11 both
reproduced, T11 at **both** SHAs. The full-bundle pairs (round 1 and 2) were 2/2 red at 16d33a13 and 0/2 at abd870c5;
with the group-only runs the batch-condition record is 16d33a13 5/5, abd870c5 2/5. Host load was higher during every
16d33a13 window (means 6.8 / 5.6 vs 5.0 / 3.8 for the full bundles; the group-only runs show the same rise-during-
composite pattern); other work shared the host throughout (an ARC runner pod and a host runner job, another lane). That
asymmetry is consistent with a load-sensitive race and is not evidence of a code difference: the code under test is
byte-identical and abd870c5 produces the same reds, including CI's T11, under the same batch condition.

Count match: every replay totals 2823 cases and 635 agents-support cases, exactly CI's population (CI: 2820/3 at
16d33a13; 2823/0 at abd870c5 twice). Round 1 reproduced two of CI's three reds at the composite; its abd870c5 replay
was green, but that pair ran under opposite load trends (host load rising to 8.85 during the composite replay, another
Mode-B batch of the same run on this host; falling during the abd870c5 replay), and §4-§6 show the identical reds at
abd870c5 and 151019db in isolation, so the pair was repeated in reverse order (round 2).

## 8. Commands (exact)

```
# artifact
GH_CONFIG_DIR=~/.config/gh-scribe gh run download 47289609667 --repo karmaterminal/openclaw-bootstrap \
  -n openclaw-local-ci-batch-local-batch-059-16d33a138973 -D /tmp/attr-47289609667-custody-artifact.55wojh/local-batch-059
# controls (one at a time; see controls/run-focused.sh, controls/run-queue.sh, controls/run-shard.sh)
export PATH="$HOME/.nvm/versions/node/v26.12.1/bin:$PATH" NO_COLOR=1 OPENCLAW_VITEST_RUNTIME=node; unset FORCE_COLOR
systemd-run --user --scope -q -p CPUQuota=200% -p MemoryMax=32G -- \
  oc-focused --worktree <tree> [--link-deps-from .../WORKTREES/cont-v9-sentinel] <file>
#   -> node scripts/run-vitest.mjs run --config test/vitest/vitest.agents-support.config.ts --maxWorkers=1 <file>  (umask 0022)
# shard replay: OPENCLAW_NODE_TEST_GROUPS_JSON=<ci/groups-compact-large-15.json> OPENCLAW_VITEST_MAX_WORKERS=4 ... \
#   systemd-run ... -- node --import tsx scripts/ci-run-node-test-shard.mts
```

## 9. Uncertainties and gaps

- The host carried other load (Mode-B hosted batches of the same run, the diagnostic loop during the first abd870c5
  block runs); the interleaved round-robin (§5) is the load-controlled SHA comparison. Per-run loadavg is in each
  `controls/interleaved/*.log` header/footer and in `controls/loadavg-timeline.txt`.
- No fresh GitNexus index existed for 16d33a13; the trace is direct-source.
- `abd870c5-spawn-acceptance run5` RUN-BROKEN is a teardown fault of another class (all cases passed); not attributed here.
- `as-16d33a13-1` also red on `subagent-reset.continuation-retention.test.ts:467` (`expected undefined to be defined`), a different file and assertion, once in 10 agents-support batch runs, under loadavg 7→11; not in CI, not attributed here, worth its own look.
- Host load was higher during every 16d33a13 replay window (4 of 4) than during the abd870c5 ones; the cause was not isolated (other seat work shared the host: an ARC runner pod, a host-runner job, another claude lane). Per-run loadavg is recorded in each `controls/shard/*/loadavg-*` and `controls/loadavg-timeline.txt`.
- Not cleared: the failing assertion is a real fixture race on the sweeper's single-flight guard; a repair (make
  `sweepOnceForTests` wait for an in-flight pass, or have `restartFrom` await the activation tick) is a follow-up for the
  test owner, outside this evidence-only lane.
