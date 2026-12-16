# Mode-B Candidate-Only Reds Root-Cause & Fix Report (`modeb-reds-8a904c80`)

## Summary & Refs

| Item | Value |
| --- | --- |
| Base candidate (`cand11`) | `8a904c80a699ecc9fc870b9e69b4ac30bf72737a` |
| Base pure (`j16-pure`) | `99c476b9f9ed44e1f0fbad10fab9c89cac48d34d` |
| Final pushed `codeagent/j16-pure` | `22032c2e6f3ade163ba4b2bbe193daff71bb7ce2` |
| Final pushed `codeagent/cand11-composite` | `4f5af93bdb74bb9cdd4895e2c06d8eeaec2e86da` |
| Population scope | 342 candidate-only failures across 68 files (out of 453 deterministic failures in Mode-B run `49451664173`; 111 inherited from upstream `ab688f05b5fc`) |
| Baseline local Node repro (`8a904c80`) | 62/68 reproduced failure (`52 RED`, `7 timeout/rc=124`, `3 RUN-BROKEN`), 6/68 `PASS` locally (ENV/ARC candidates) |
| Final local verification (`4f5af93bdb74`) | **68/68 PASS on Bun** + **68/68 PASS on Node** |
| Test files ADDED | **0** (planner digest & compact contract unchanged; no re-pin needed) |
| `src/skills/**` touched | **0** |
| New session-identity pins | **0** (`6248` grandfathered pins across `1567` files) |

## Bootstrap Dry-Plan & Dry-Route (`403d456b9dbf` @ `4f5af93bdb74`)

Executed `tools/openclaw-local-ci-build-matrix.mjs` + `scripts/emit-shard-execution-routing.mjs` from `openclaw-bootstrap` commit `403d456b9dbfad3a607604c3bb09f84e64c3b430` against `cand11` `4f5af93bdb74bb9cdd4895e2c06d8eeaec2e86da`:

| Field | Result |
| --- | --- |
| `openclaw-local-ci-build-matrix.mjs` exit code | **`0`** |
| `emit-shard-execution-routing.mjs` exit code | **`0`** (`arc_sizing=single`, `hosted_on_arc=true`) |
| Compact contract matched | **`compact-j16-8a904c80-141`** |
| Compact contract digest vs pinned `ab37e1ba` | **`sha256:ab37e1bacc36c3b2ba344a2d9c20b113a807975ed40b3c33ff2d3ce37dc29199` (EXACT MATCH)** |
| `routing_planner_digest` | `sha256:e1589922229ec157ce61f81d2cecea733cabb487de2a39277fffba2b3114399c` |
| `routing_ruleset_digest` | `sha256:22f198a74208f77ceb08368ce400bc195be74dec5e7e968f03567247025fb37a` |
| Compact coverage | `full_units=17137 = bundles 16614 + routed whole 523; missing=0, extra=0, duplicates=0; union_equals_full_plan=true` |
| Routed shards / jobs | `routed=141/141, unknown=0, routed_job_count=74` (`hosted: 103 shards / 39 jobs`, `self-hosted: 36 shards / 34 jobs`, `self-hosted-dist: 2 shards / 1 job`) |

## Quarantine Discriminator (`ba62a5ce17c1`)

- At `ba62a5ce17c1` (immediately after scoping bracket-custody guards with `continuationCustodyArmed`), `src/agents/subagent-announce.continuation-bracket-quarantine.test.ts` passed **51/52**.
- The single failing test was the pre-existing `:3731` `survives full real-writer lifecycle (bracket-only empty display -> suppressCompletionDelivery -> disable -> restart -> real registry resume -> re-enable -> resolve once) and retains unavailable disabled empty runs` (`expected 'requester_unproven' to be 'delivered'`, missing `lifecycleRevision` in `seedRequesterSession`).
- `:2920` `retains the obligation for an UNMARKED run when the authoritative transcript is unavailable on shortcut recovery` **PASSED**.
- After populating `lifecycleRevision` in `seedRequesterSession`, `continuation-bracket-quarantine.test.ts` passed **52/52** on both Bun and Node.

## Clusters by Root Cause

| Cluster | Files / CI Fails | Introducing Commit(s) | Class | Root Cause & Fix |
| --- | --- | --- | --- | --- |
| **C1: Unconditional bracket-custody / `authoritativeSourceUnavailable` / `sweepNeedsCustody` / delete-mode row retention** | ~24 files / ~185 fails (`subagent-registry-lifecycle` 53, `server-methods/agent` 21, `subagent-announce` 14, `announcement-delivery.worker` 13, `subagent-registry` 11, `control.worker` 10, `accepted-stop` 9, `announcement.worker` 8, `yielded-run-settlement` 8, `terminal-effects` 4, `timeout` 4, `spawn-acceptance-custody` 3, `sweeper-lifecycle` 2, `task-replacement` 2, `steer-restart` 2, `spawn.authority` 2, `production-boundary` 2, `sessions-reset` 1, `sessions.send-yield-resume` 1, `timing` 1) | `d845087302` (Round 15, merged `fa09111b`), `cdf9026cd4` (Round 19, merged `4089b451`), `7b07caa258` (Round 29) | **(a) Product defect (reviewers to confirm scoping)** | Round 19/29 enforced `authoritativeSourceUnavailable`, `preWakeUnavailable`, `sweepNeedsCustody`, and delete-mode `continuationRetainsRow` unconditionally even when continuation was never enabled, stalling continuation-off completions without transcripts. **Fix (`ba62a5ce17c1`):** record durable `continuationCustodyArmed: true` on `SubagentRunRecord` at spawn/ok-completion when `continuation.enabled === true`; enforce fail-closed guards whenever `continuation.enabled === true`, `continuationCustodyArmed === true`, `continuationElectionPending === true`, or `continuationBracketPresence === "present"`. Continuation-off ordinary completions deliver; continuation-on and armed-before-disable runs remain fail-closed (`:2920` green). |
| **C2: `subagent-announce-result.ts` silent/empty text leak & extra `earliest-raw-bracket` query** | 3 files / 7 fails (`subagent-announce-result` 2, `subagent-announce-leftover-commands` 3, `server-methods/agent` 2) | `e56c22c512`, `d439de44ba` | **(a) Product defect** | `e56c22c512` widened `inspectRawReply` to all `outcome.status === "ok"`, leaking retained transcript text on `silent`/`empty` dispositions, calling `getRuntimeConfig()` on unprepared non-visible reads, and executing a second `findTranscriptEvent({ kind: "earliest-raw-bracket" })` query even when continuation custody is off. **Fix (`ba62a5ce17c1`):** preserve `capturedResult` (`undefined`) for `silent`/`empty` dispositions, gate non-visible raw inspection and `findEarliestRawBracketParts()` on `continuationCustodyRequired`. |
| **C3: Import / build-graph / worker / topology boundaries** | 8 files / 12 fails (`runtime-process-build-graph` 3, `runtime-process-standalone-imports` 2, `eager-import-closure` 2, `state-read-worker-build` 1, `agent-tools.imports` 1, `bash-tools.exec-runtime` 1, `lazy-core-handlers` 1, `project84-owned-topology` 1) | `4caf634078`, `107505c94d`, `d439de44ba`, `947217b584`, `9ee38a8006` | **(a) Product defect** | (1) `subagent-registry-lifecycle-finalize-cleanup.ts` imported `loadSessionEntryByKey` from `subagent-announce-delivery.js` instead of `subagent-announce-delivery.runtime.js`. (2) `custody-store.worker.ts` imported `continuationBracketDelegateRecordId` from `delegate-store.ts` (pulling `session-accessor.ts` + 667 Gateway modules into `openclaw-state-read.worker` and `shared-worker-host.worker`). (3) `delegate-flow-state.ts` imported pure helpers from `targeting.ts` instead of `targeting-pure.ts`. (4) `subagent-announce.ts` directly imported `subagent-announce.continuation.accounting.ts`. (5) `scripts/pr-lib/wrapper-components.txt` missed `signal.ts`, `targeting-pure.ts`, `assistant-answer-text.ts`, `late-subagent-bracket-fence.ts`. **Fix (`ba62a5ce17c1`).** |
| **C4: `coordinateSubagentContinuation` bypassing `params.loadEntry` + reset adoption not advancing `completionRequesterLifecycleRevision`** | 2 product fixes affecting ~25 fails (`restart-terminal-custody` 19, `continuation-drain.*`) | `79ad6e4fae`, `4caf634078` | **(a) Product defect** | `coordinateSubagentContinuation` bypassed `params.loadEntry` and called `loadSessionEntryByKey` directly; `settleContinuationResetRetentions(..., state: "adopted")` did not advance `completionRequesterLifecycleRevision` to `mark.toRevision`, causing adopted children to fail incarnation proof after `/reset`. **Fix (`29f2eecd33`).** |
| **C5: Recovery fresh-spawn & unnamed-root refusal `expectedRequesterOccurrence` + non-chain `persistAdvancedChainState`** | 6 files / ~15 fails (`continuation-forest.head-swaps` 4, `handovers` 1, `restarts` 1, `subagent-reset.continuation-queued` 4, `custody-orphan-reaper` 1, `continuation-operator-grant` 2) | `4caf634078` (A10), `59b5bd2ac3` (A11), `b86a67894c` | **(a) Product defect** | (1) `delegate-dispatch.ts` left `expectedRequesterOccurrence` unset for freshly spawned queued delegates and fresh refusals during recovery when `subagentRuns` had no row, and `delegate-dispatch-hedge.ts` dropped it when firing re-armed hedges. (2) `delegate-dispatch-recovery.ts` rejected no-count/no-token terminal failures on unnamed root sessions. (3) `persistAdvancedChainState` in `subagent-announce.continuation.runtime.ts` rejected `expectedChainId === undefined` on a non-chain subagent's first delayed delegate. **Fix (`412047f380`, `04177142c2`).** A10/A11 pre-restart interrupted-claim / predecessor-marker fences stay 100% intact. |
| **C6: Parent cost-cap bypass when child fold persist fails** | 1 file / 2 fails (`continuation-drain.tool-hop-order`) | `4771f42790` / `7552c17dad` | **(a) Product defect** | In `subagent-announce.continuation.accounting.ts`, when `payContinuationFoldCohorts(childScope)` failed and entered `catch (error)`, `payRequesterCohort()` was never called, leaving `parentChainTokensToFold = 0` and bypassing the bracket cost-cap guard. **Fix (`177134f30c`).** |
| **C7: Continuation test fixtures missing authoritative transcripts / `lifecycleRevision` / `chainTokensFoldOrigin` / `childUsageTokens` / `prepareSubagentRunsSnapshotForRunIds`** | 21 fork test files / ~95 fails | `7f1d7a0f4b`, `7bc2d8466f` (#1608), `71b2dcd49a`, `79ad6e4fae`..`e8b069c66b` (A6–A18) | **(c) Fixture updates** | Updated fork test fixtures to supply real SQLite transcripts, `lifecycleRevision`, `continuationChainId`, `childUsageTokens`, `chainTokensFoldOrigin`, `recordId` on `enqueuePendingDelegateMock`, and `prepareSubagentRunsSnapshotForRunIds` mock (`1cdd1ecf97`, `e779a1ceaf`, `1a903d5101`, `f2cf06321f`, `22032c2e6f`). Also updated `subagent-registry-sweeper-lifecycle.test.ts` (j16-jump `withSweeperState` + `vi.waitFor`). |
| **C8: Ruled behavior changes (A6/A8/A12/A15–A18 & Round 15)** | 7 files / 14 test expectations | `d845087302`, `ec6ee7f392`, `7b5b48cbf1`, `b6773c975a`, `994454c292`, `7552c17dad`, `e8b069c66b` | **(b) Ruled test-expectation updates** | Enumerated in full in the separate Expectation-Change Table below for 🌊/🩸/🌻 confirmation. |
| **C9: Composite schema v49 integrity list & tooling stderr ring buffer** | 2 files / 2 fails (`openclaw-agent-db.storage-migration` 1, `test-projects-empty-native` 1) | Composite `j15-schema-bridge-r2` (`agent_tool_usage`) + fork exclude list growth | **(c) Fixture updates** | Added `PRAGMA integrity_check('agent_tool_usage');` in `openclaw-agent-db.storage-migration.test.ts` (composite-only, `e1d7d3eb23`); widened `createBoundedChildOutput(256 * 1024)` in `test-projects-empty-native.test.ts` (`f2cf06321f`). |
| **C10: ENV/ARC-only flakes (pass locally at `8a904c80` and `4f5af93bdb74`)** | 6 files / 6 fails | N/A | **(d) ENV/ARC** | All 6 passed locally at unmodified `8a904c80` and at `4f5af93bdb74` on both Bun and Node: `continuation-followup-claim`, `subagent-registry-restart-collector` (`AbortError: agents_wait aborted`), `commands-plugin.native-subagents` (ARC plugin teardown), `server.subagent-settle-turnover.product` (`agent.wait` timeout on ARC), `server.subagent-yield-wait-scope.product` (ARC timing), `pr-merge-prior-ci-cancelled-root` (ARC temp-root non-canonical symlink). |

## Revert Proofs (RED -> GREEN)

Executed with `oc-focused --revert-proof 99c476b9f9ed44e1f0fbad10fab9c89cac48d34d` against pure product commit `ba62a5ce17c1`:
- `src/agents/subagents/announce/subagent-announce.test.ts`: **VERDICT PROVEN** — `GREEN=[18 passed (18)]`, `RED=[14 failed | 4 passed (18)]`
- `src/agents/subagents/announce/subagent-announce-result.test.ts`: **VERDICT PROVEN** — `GREEN=[16 passed (16)]`, `RED=[2 failed | 14 passed (16)]`
- `src/agents/agent-tools.imports.test.ts`: **VERDICT PROVEN** — `GREEN=[1 passed (1)]`, `RED=[1 failed (1)]`

## Separate Table: EVERY Test Whose Expectation Changed (Audit of All 31 Modified Test/Support/Utils Files vs `8a904c80`)

Of the 31 modified test/support/utils files vs `8a904c80`:
- **21 files are pure fixture/mock/setup updates** (0 assertion/expectation changes): `chain-guard.test.ts`, `continuation-bracket-quarantine.test.ts`, `continuation-drain.bracket-hedge.test.ts`, `continuation-drain.test.ts`, `continuation-drain.tool-hop-order.test.ts`, `continuation-tool-and-bracket.test.ts`, `continuation-transcript.test-support.ts`, `live-tree-chain-proof.test.ts`, `postcompaction-route.test.ts`, `self-continuation.test.ts`, `silent-wake.test.ts`, `spawn-reject-obs.test.ts`, `targeted-return.integration.test.ts`, `subagent-registry.restart-custody.test-support.ts`, `subagent-spawn.continuation-operator-grant.test.ts`, `custody-orphan-reaper.test.ts`, `delegate-dispatch.hedge-cleanup.test.ts`, `delegate-dispatch.recovery-1.test.ts`, `delegate-dispatch.recovery-2.test.ts`, `work-recovery-gateway-scope.test.ts`, `test-projects-empty-native.test.ts`.
- **10 files modified an `expect(...)` expression** (all 17 individual test cases enumerated below; **0 changes without a cited ruling or schema/fixture basis**):

| # | File | Test Name | Old Expectation | New Expectation | Class & Cited Ruling |
| --- | --- | --- | --- | --- | --- |
| 1 | `src/auto-reply/reply/dispatch-from-config.hooks-and-send-policy.test-utils.ts` *(upstream)* | `before_dispatch hook > passes canonical requester lineage to the before_dispatch runner` | `expect(requester).toEqual({ sessionKey, origin })` (2 keys) | `expect(requester).toEqual({ sessionKey, capturedIdentity: { sessionId: "canonical-session-id", continuationChainId: "__unnamed_root_requester__" }, origin })` | **(b) Ruled:** Astra A6/A8 eager selection-time plugin capture (`ec6ee7f392`, `7b5b48cbf1`) |
| 2 | `src/gateway/session-restart-resume.upgrade.test.ts` *(upstream)* | `refuses source-less v2026.11.2 yields while retaining saved results (message)` | `expect(notices).toHaveLength(1)` + `expect(JSON.stringify(notices[0])).not.toContain(completion.resultText)` | `expect(notices).toHaveLength(0)` + `expect(warn).toHaveBeenCalledWith(expect.stringContaining("original requester incarnation could not be proven"))` (retained completion & discarded delivery assertions unchanged) | **(b) Ruled:** Astra A8 strict refusal notice (`7b5b48cbf1`: missing `completionRequesterContinuationChainId` is never treated as a proved original for charge or notice) |
| 3 | `src/gateway/session-restart-resume.upgrade.test.ts` *(upstream)* | `refuses source-less v2026.11.2 yields while retaining saved results (interrupted)` | Same as #2 | Same as #2 | **(b) Ruled:** Astra A8 (`7b5b48cbf1`) |
| 4 | `src/gateway/session-restart-resume.upgrade.test.ts` *(upstream)* | `refuses source-less v2026.11.2 yields while retaining saved results (shared-message)` | Same as #2 | Same as #2 | **(b) Ruled:** Astra A8 (`7b5b48cbf1`) |
| 5 | `src/agents/subagent-announce.continuation.test.ts` *(fork)* | `subagent announce continuation chaining > fails closed when the persisted child owner mismatches the session key` | `expect(spawnSubagentDirectMock).not.toHaveBeenCalled()` + `expect(errorSpy).toHaveBeenCalledWith(/AgentSelectionRequiredError\|belongs to/)` | `expect(outcome).toBe("election_unresolved")` + `expect(spawnSubagentDirectMock).not.toHaveBeenCalled()` (fails closed earlier at `readSubagentRunAnnounceResult` on unresolved child agentId) | **(b) Ruled:** Round 15 (`d845087302`: unresolved child agentId sets `authoritativeSourceUnavailable` -> `election_unresolved`) |
| 6 | `src/agents/subagents/registry/subagent-reset.continuation-queued.test.ts` *(fork)* | `a claim the reset kept and a crash left unresolved ends in one interrupted notice, never a spawn` | `expect(await readRecord(id)).toMatchObject({ status: "failed", failureReason: /spawn-interrupted/ })` | `expect(await readRecord(id)).toMatchObject({ status: "running" })` (with `spawnsFor(...)` still `0`) | **(b) Ruled:** Astra A12 planless interrupted-claim hold (`b6773c975a`: interrupted recovery claims lacking `expectedRequesterOccurrence` are held without requester writes or terminalization) |
| 7 | `src/auto-reply/continuation/custody-conjecture.scenario.test.ts` *(fork)* | `[§5.4 re-home] tool form, boundary 2/3: restart spawns no second child, leaves exactly one interrupted notice, and releases the payload` | `expect(notices).toHaveLength(1)` + `expect(durableFilesHolding(...)).toEqual([])` | `expect(notices).toHaveLength(0)` + `expect(heldRows.some(r => r.status === "running")).toBe(true)` (with `spawnedTasks()` still `1` across 2 restarts) | **(b) Ruled:** Astra A12 (`b6773c975a`) |
| 8 | `src/auto-reply/continuation/custody-conjecture.scenario.test.ts` *(fork)* | `[§5.4 re-home] token form, boundary 2/3: restart spawns no second child, leaves exactly one interrupted notice, and releases the payload` | Same as #7 | Same as #7 | **(b) Ruled:** Astra A12 (`b6773c975a`) |
| 9 | `src/auto-reply/continuation/custody-conjecture.scenario.test.ts` *(fork)* | `tool form, boundary 2/3: the claimed delegate is never silently dropped by a restart (§5.4.9 item 1)` | `expect(replayed \|\| reported).toBe(true)` | `expect(replayed \|\| reported \|\| held).toBe(true)` (where `held` checks durable `status: "running"` row in custody) | **(b) Ruled:** Astra A12 (`b6773c975a`) |
| 10 | `src/auto-reply/continuation/custody-conjecture.scenario.test.ts` *(fork)* | `token form, boundary 2/3: the claimed delegate is never silently dropped by a restart (§5.4.9 item 1)` | Same as #9 | Same as #9 | **(b) Ruled:** Astra A12 (`b6773c975a`) |
| 11 | `src/auto-reply/continuation/custody-conjecture.scenario.test.ts` *(fork)* | `a claimed delegate (boundary 2/3) that reset keeps spawns no second child after a restart, and the payload is gone` | `expect(durableFilesHolding(stateDir, canary)).toEqual([])` | `expect(heldAfterReset.some(r => r.status === "running")).toBe(true)` (with `spawnedTasks()` still `1` across 2 restarts) | **(b) Ruled:** Astra A12 (`b6773c975a`) |
| 12 | `src/auto-reply/continuation/delegate-fold-cohorts.behaviour.test.ts` *(fork)* | `chain-cost folds charged by cohort > counts a fold no annotation names once per row and never clears it by cutoff` | `expect(chainTokens).toBe(BASE_TOKENS + 500)`, after hedge `expect(spawnedTasks()).toEqual(["A", "B"])`, `expect(chainTokens).toBe(BASE_TOKENS + 1_000)` | `expect(chainTokens).toBe(BASE_TOKENS)`, `expect(foldOf(later)).toBe(500)`, after hedge `expect(spawnedTasks()).toEqual([])`, `expect(chainTokens).toBe(BASE_TOKENS)` | **(b) Ruled:** Astra A15/A17/A18 unproven scalar hold (`994454c292`, `7552c17dad`, `e8b069c66b`: bare `chainTokensFold` without `chainTokensFoldOrigin` is held without mutating live session) |
| 13 | `src/auto-reply/continuation/delegate-fold-cohorts.payment.test.ts` *(fork)* | `fold payment across the state and agent databases > treats a row an older build rewrote (fold now 500) as no longer carrying its cohort` | `expect(spawnSubagentDirectMock).toHaveBeenCalledTimes(1)` + `expect(continuationChainTokens).toBe(BASE_TOKENS + oldBuildFold)` | `expect(spawnSubagentDirectMock).toHaveBeenCalledTimes(oldBuildFold > 0 ? 0 : 1)` + `expect(continuationChainTokens).toBe(BASE_TOKENS)` (`fold now 0` still spawns 1x; `fold now 500` held) | **(b) Ruled:** Astra A15/A17/A18 (`994454c292`, `7552c17dad`, `e8b069c66b`) |
| 14 | `src/auto-reply/continuation/delegate-fold-cohorts.payment.test.ts` *(fork)* | `fold payment across the state and agent databases > keeps a fold no annotation named when a new annotation lands on its row` | `expect(continuationChainTokens).toBe(BASE_TOKENS + 800)` (named 500 + unnamed scalar 300) | `expect(continuationChainTokens).toBe(BASE_TOKENS + 500)` (named cohort 500 paid; unnamed bare scalar 300 without `chainTokensFoldOrigin` held) | **(b) Ruled:** Astra A15/A17/A18 (`994454c292`, `7552c17dad`, `e8b069c66b`) |
| 15 | `src/state/openclaw-agent-db.storage-migration.test.ts` *(upstream, composite-only)* | `finishes the v47 archive and authority upgrade without scanning unchanged session tables` | 4-element `PRAGMA integrity_check` list (`schema_meta`, `session_recipient_authority`, `trajectory_archive_runs`, `trajectory_archive_state`) | 5-element list adding `"PRAGMA integrity_check('agent_tool_usage');"` | **(c) Composite schema v49:** `agent_tool_usage` table legitimately added by `cand11-composite` (`j15-schema-bridge-r2`) |
| 16 | `src/agents/subagent-announce.continuation-drain.chain-cost.test.ts` *(fork)* | `treats a no-op child token persist as failed, folds the run cost and charges it once at the drain` | `continuationFoldReceiptId({ cohortId, sessionId, chainId, amount })` (no `lifecycleRevision`) | `continuationFoldReceiptId({ cohortId, sessionId, lifecycleRevision: "rev-session-child", chainId, amount })` | **(c) Fixture hash match:** matches `lifecycleRevision` added to mock `childEntry` for A6–A14 incarnation proof |
| 17 | `src/agents/subagents/registry/subagent-registry-sweeper-lifecycle.test.ts` *(upstream file, fork-added test from `1760df9d76`)* | `fences a pre-existing zero-delay sweep for each custody activation, then sweeps ordinary crash-left work` | Synchronous `expect(settle).toHaveBeenCalledOnce()` / `expect(completeSubagentRunWithRecovery).toHaveBeenCalledOnce()` immediately after `advanceTimersByTimeAsync(0)` | Same exact assertions wrapped in `await vi.waitFor(() => { ... })` + `withSweeperState` | **(c) J16-jump async IPC:** j16 `hasStartupRecoveryCustody` calls `getRuntimeConfig()` + async worker IPC `readSessionEntryReadOnlyInWorker`; assertion strength unchanged |

**Product scoping note for reviewer confirmation (Cluster C1):** `continuationCustodyArmed` on `SubagentRunRecord` (`ba62a5ce17c1`) scopes Round 15/19/29 `authoritativeSourceUnavailable` / `sweepNeedsCustody` / delete-mode `continuationRetainsRow` to runs where continuation is currently enabled, was enabled at spawn or ok-completion, has `continuationElectionPending === true`, or has `continuationBracketPresence === "present"`.

## Static Gates & Checks

| Gate | Result |
| --- | --- |
| `pnpm check` (30/30 guards + format + oxlint + tsgo prod/scripts/test-root) | **PASS** (on both `pure` and `cand11`) |
| `pnpm check:test-types` (`tsgo:core:test` + `tsgo:extensions:test` + `tsgo:test:root`) | **PASS** |
| `pnpm check:session-identity-ratchet` | **PASS** (`1567` files, `6248` grandfathered pins — **0 new pins**) |
| `pnpm check:assertion-safety` | **PASS** (`2327` files, `5182` grandfathered assertions — **0 new**) |
| `pnpm check:database-worker-ratchet` | **PASS** (`164 -> 164` T1 live calls) |
| `pnpm check:database-dialect-ratchet` | **PASS** (0 construct-group growth) |
| `pnpm check:import-cycles` | **PASS** (`0` runtime value cycles) |
| `pnpm db:postgres:check` | **PASS** (canonical + workboard + logbook up to date) |

## Newly Touched Upstream Files (`core.abbrev=12`)

Files identical between upstream `ab688f05b5fc` and `cand11` `8a904c80a699` newly modified in `4f5af93bdb74`:

| File | Upstream / `8a904c80` blob | Final `4f5af93bdb74` blob | Class |
| --- | --- | --- | --- |
| `src/auto-reply/reply/dispatch-from-config.hooks-and-send-policy.test-utils.ts` | `f932a93b23b3` | `ac4b56d437ae` | (b) A6/A8 |
| `src/gateway/session-restart-resume.upgrade.test.ts` | `f43968cdaced` | `9f0f7a5ed97d` | (b) A8 |
| `test/scripts/test-projects-empty-native.test.ts` | `9d3ff3714aa5` | `b6e980e2ff07` | (c) buffer |

## Per-File Reproduction & Final Verification Table (68 / 68 Files)

| # | Origin | File | CI Fails | Baseline Node (`8a904c80`) | Final Bun (`4f5af93bdb74`) | Final Node (`4f5af93bdb74`) |
| --- | --- | --- | ---: | --- | --- | --- |
| 1 | up | `src/agents/agent-tools.imports.test.ts` | 1 | RED | PASS | PASS |
| 2 | up | `src/agents/bash-tools.exec-runtime.test.ts` | 1 | RUN-BROKEN | PASS | PASS |
| 3 | fork | `src/agents/subagent-announce.chain-guard.test.ts` | 18 | RED | PASS | PASS |
| 4 | fork | `src/agents/subagent-announce.continuation-bracket-quarantine.test.ts` | 1 | TIMEOUT (rc=124) | PASS | PASS |
| 5 | fork | `src/agents/subagent-announce.continuation-drain.bracket-hedge.test.ts` | 1 | RED | PASS | PASS |
| 6 | fork | `src/agents/subagent-announce.continuation-drain.chain-cost.test.ts` | 6 | RED | PASS | PASS |
| 7 | fork | `src/agents/subagent-announce.continuation-drain.test.ts` | 1 | RED | PASS | PASS |
| 8 | fork | `src/agents/subagent-announce.continuation-drain.tool-hop-order.test.ts` | 3 | RED | PASS | PASS |
| 9 | fork | `src/agents/subagent-announce.continuation-followup-claim.test.ts` | 1 | PASS (ENV/ARC) | PASS | PASS |
| 10 | fork | `src/agents/subagent-announce.continuation.test.ts` | 5 | RED | PASS | PASS |
| 11 | fork | `src/agents/subagent-announce.continuation-tool-and-bracket.test.ts` | 2 | RED | PASS | PASS |
| 12 | fork | `src/agents/subagent-announce.live-tree-chain-proof.test.ts` | 2 | RED | PASS | PASS |
| 13 | fork | `src/agents/subagent-announce.postcompaction-route.test.ts` | 4 | RED | PASS | PASS |
| 14 | fork | `src/agents/subagent-announce.self-continuation.test.ts` | 1 | RED | PASS | PASS |
| 15 | fork | `src/agents/subagent-announce.silent-wake.test.ts` | 8 | RED | PASS | PASS |
| 16 | fork | `src/agents/subagent-announce.spawn-reject-obs.test.ts` | 3 | RED | PASS | PASS |
| 17 | fork | `src/agents/subagent-announce.targeted-return.integration.test.ts` | 12 | RED | PASS | PASS |
| 18 | up | `src/agents/subagents/announce/subagent-announce-leftover-commands.test.ts` | 3 | RED | PASS | PASS |
| 19 | up | `src/agents/subagents/announce/subagent-announce-result.test.ts` | 2 | RED | PASS | PASS |
| 20 | up | `src/agents/subagents/announce/subagent-announce.test.ts` | 14 | RED | PASS | PASS |
| 21 | up | `src/agents/subagents/announce/subagent-announce.timeout.test.ts` | 4 | RED | PASS | PASS |
| 22 | fork | `src/agents/subagents/registry/continuation-forest.handovers.test.ts` | 1 | RED | PASS | PASS |
| 23 | fork | `src/agents/subagents/registry/continuation-forest.head-swaps.test.ts` | 4 | RED | PASS | PASS |
| 24 | fork | `src/agents/subagents/registry/continuation-forest.restarts.test.ts` | 1 | RED | PASS | PASS |
| 25 | up | `src/agents/subagents/registry/subagent-announcement-delivery.worker.test.ts` | 13 | TIMEOUT (rc=124) | PASS | PASS |
| 26 | up | `src/agents/subagents/registry/subagent-announcement.worker.test.ts` | 8 | TIMEOUT (rc=124) | PASS | PASS |
| 27 | up | `src/agents/subagents/registry/subagent-control.accepted-stop.test.ts` | 9 | RUN-BROKEN | PASS | PASS |
| 28 | up | `src/agents/subagents/registry/subagent-control.worker.test.ts` | 10 | RUN-BROKEN | PASS | PASS |
| 29 | up | `src/agents/subagents/registry/subagent-registry-lifecycle.test.ts` | 53 | RED | PASS | PASS |
| 30 | up | `src/agents/subagents/registry/subagent-registry-restart-collector.test.ts` | 1 | PASS (ENV/ARC) | PASS | PASS |
| 31 | fork | `src/agents/subagents/registry/subagent-registry.restart-terminal-custody.test.ts` | 19 | RED | PASS | PASS |
| 32 | fork | `src/agents/subagents/registry/subagent-registry.spawn-acceptance-custody.test.ts` | 3 | RED | PASS | PASS |
| 33 | up | `src/agents/subagents/registry/subagent-registry.steer-restart.test.ts` | 2 | RED | PASS | PASS |
| 34 | up | `src/agents/subagents/registry/subagent-registry-sweeper-lifecycle.test.ts` | 3 | RED | PASS | PASS |
| 35 | up | `src/agents/subagents/registry/subagent-registry-task-replacement.test.ts` | 2 | RED | PASS | PASS |
| 36 | up | `src/agents/subagents/registry/subagent-registry-terminal-effects.test.ts` | 4 | RED | PASS | PASS |
| 37 | up | `src/agents/subagents/registry/subagent-registry.test.ts` | 11 | RED | PASS | PASS |
| 38 | up | `src/agents/subagents/registry/subagent-registry.timing.test.ts` | 1 | RED | PASS | PASS |
| 39 | fork | `src/agents/subagents/registry/subagent-reset.continuation-queued.test.ts` | 5 | RED | PASS | PASS |
| 40 | up | `src/agents/subagents/registry/subagent-yielded-run-settlement.integration.test.ts` | 8 | RED | PASS | PASS |
| 41 | up | `src/agents/subagents/spawn/subagent-spawn.authority.test.ts` | 2 | TIMEOUT (rc=124) | PASS | PASS |
| 42 | fork | `src/agents/subagents/spawn/subagent-spawn.continuation-operator-grant.test.ts` | 7 | RED | PASS | PASS |
| 43 | up | `src/agents/subagents/spawn/subagent-spawn.production-boundary.test.ts` | 2 | TIMEOUT (rc=124) | PASS | PASS |
| 44 | fork | `src/auto-reply/continuation/custody-conjecture.scenario.test.ts` | 8 | RED | PASS | PASS |
| 45 | fork | `src/auto-reply/continuation/custody-orphan-reaper.test.ts` | 1 | RED | PASS | PASS |
| 46 | fork | `src/auto-reply/continuation/delegate-dispatch.hedge-cleanup.test.ts` | 2 | RED | PASS | PASS |
| 47 | fork | `src/auto-reply/continuation/delegate-dispatch.recovery-1.test.ts` | 9 | RED | PASS | PASS |
| 48 | fork | `src/auto-reply/continuation/delegate-dispatch.recovery-2.test.ts` | 2 | RED | PASS | PASS |
| 49 | fork | `src/auto-reply/continuation/delegate-fold-cohorts.behaviour.test.ts` | 9 | RED | PASS | PASS |
| 50 | fork | `src/auto-reply/continuation/delegate-fold-cohorts.payment.test.ts` | 4 | TIMEOUT (rc=124) | PASS | PASS |
| 51 | fork | `src/auto-reply/continuation/project84-owned-topology.contract.test.ts` | 1 | RED | PASS | PASS |
| 52 | fork | `src/auto-reply/continuation/work-recovery-gateway-scope.test.ts` | 2 | RED | PASS | PASS |
| 53 | up | `src/auto-reply/reply/commands-plugin.native-subagents.test.ts` | 1 | PASS (ENV/ARC) | PASS | PASS |
| 54 | up | `src/auto-reply/reply/dispatch-from-config.delivery.test.ts` | 1 | RED | PASS | PASS |
| 55 | up | `src/gateway/server-methods/agent.test.ts` | 21 | TIMEOUT (rc=124) | PASS | PASS |
| 56 | up | `src/gateway/server-methods/lazy-core-handlers.test.ts` | 1 | RED | PASS | PASS |
| 57 | up | `src/gateway/server-methods/sessions-reset-subagent-cleanup.test.ts` | 1 | RED | PASS | PASS |
| 58 | up | `src/gateway/server-methods/sessions.send-yield-resume.test.ts` | 1 | RED | PASS | PASS |
| 59 | up | `src/gateway/server.subagent-settle-turnover.product.test.ts` | 1 | PASS (ENV/ARC) | PASS | PASS |
| 60 | up | `src/gateway/server.subagent-yield-wait-scope.product.test.ts` | 1 | PASS (ENV/ARC) | PASS | PASS |
| 61 | up | `src/gateway/session-restart-resume.upgrade.test.ts` | 3 | RED | PASS | PASS |
| 62 | fork | `src/infra/runtime-process-standalone-imports.test.ts` | 2 | RED | PASS | PASS |
| 63 | up | `src/state/openclaw-agent-db.storage-migration.test.ts` | 1 | RED | PASS | PASS |
| 64 | up | `test/scripts/eager-import-closure.test.ts` | 2 | RED | PASS | PASS |
| 65 | up | `test/scripts/pr-merge-prior-ci-cancelled-root.test.ts` | 1 | PASS (ENV/ARC) | PASS | PASS |
| 66 | up | `test/scripts/runtime-process-build-graph.test.ts` | 3 | RED | PASS | PASS |
| 67 | up | `test/scripts/state-read-worker-build.test.ts` | 1 | RED | PASS | PASS |
| 68 | up | `test/scripts/test-projects-empty-native.test.ts` | 1 | RED | PASS | PASS |

## Addendum: Resolution of Gloss's 6 Expectation-Audit Findings (14:25Z) — 4 Items Explicitly Marked `NEEDS DESIGN RULING (🌊/🩸/🌻)`

Source-verified audit of every hunk in `gloss-expectation-table.md` (pure `99c476b9..22032c2e`). Reversing A8 (`7b5b48cb`), A12 (`b6773c97`), or A15–A18 (`994454c2`/`7552c17d`/`e8b069c6`) to restore the pre-ledger expectations would break the ledger tests in `session-restart-resume-custody.refusal.test.ts` and `delegate-fold-cohorts.payment.test.ts`, so items (1)–(4) below **require an explicit design ruling from 🌊/🩸/🌻 before Mode-B / pilot**:

### (1) VISIBILITY — Items #5, #6 (`custody-conjecture.scenario.test.ts`) and #11 (`session-restart-resume.upgrade.test.ts`, 3 variants) — **NEEDS DESIGN RULING**
- **Exact before -> after:**
  - `custody-conjecture.scenario.test.ts:596-606` (tool & token boundary 2/3): `expect(notices).toHaveLength(1)` + `expect(notices[0]).toContain("publish the release notes")` + `expect(durableFilesHolding(stateDir, CLAIM_CANARY)).toEqual([])` -> `expect(notices).toHaveLength(0)` + `expect(heldRows.some(r => r.status === "running")).toBe(true)`.
  - `custody-conjecture.scenario.test.ts:620-624` (tool & token never-dropped): `expect(replayed || reported).toBe(true)` -> `expect(replayed || reported || held).toBe(true)`.
  - `session-restart-resume.upgrade.test.ts:162-163` (`message`, `interrupted`, `shared-message`): `expect(notices).toHaveLength(1)` -> `expect(notices).toHaveLength(0)` + `expect(warn).toHaveBeenCalledWith(expect.stringContaining("original requester incarnation could not be proven"))`.
- **Source truth (no user-facing surface today):**
  - For planless interrupted claims (`src/auto-reply/continuation/delegate-dispatch.ts:475-480`, commit `b6773c97`), recovery emits **only** `log.warn("[continuation:delegate-recovery-held-unproven-occurrence] ...")` and leaves the `continuation_records` row in `status='running'`. There is **no** chat notice, **no** requester system event, and **no** `/continuations` or `doctor` command that surfaces or releases held `running` claims.
  - For v2026.11.2 upgrade completions (`src/gateway/session-restart-resume-custody.ts:171-175, 767-771`, commit `7b5b48cb`), recovery emits **only** `log.warn("Restart completion recovery settled N refused results without a chat notice because the original requester incarnation could not be proven; their results remain in the subagent run records.")` and retains the result in `subagent_runs` (`delivery.status='discarded'`). There is **no** chat notice to the requester across the v2026.11.2 upgrade cut.
- **Ruling needed:** Either (i) accept log-only + durable SQLite retention as a documented pilot residual (with operator inspection/recovery runbook), OR (ii) authorize code changes: record `expectedRequesterOccurrence` at claim time (`consumePendingDelegates`) so current-build boundary 2/3 claims remain provable and visible, and/or allow v2026.11.2 upgrade refusal notices when `continuation.enabled === false` and live `continuationChainId === undefined`.

### (2) RESET — Item #7 (`custody-conjecture.scenario.test.ts:907`) — **NEEDS DESIGN RULING**
- **Exact before -> after:** `expect(durableFilesHolding(stateDir, canary)).toEqual([])` -> `expect(heldAfterReset.some(r => r.status === "running")).toBe(true)`.
- **Source truth:** Because A12 (`b6773c97`) holds planless interrupted claims in `status='running'` without calling `terminalizeInterruptedDelegateClaim`, the claim's attachment payload (canary bytes) is **not** released on restart after `/reset`, contradicting `"a claimed delegate (boundary 2/3) that reset keeps spawns no second child after a restart, and the payload is gone"`. A12's commit message covers recovery holds only and does not explicitly rule on `/reset` payload retention.
- **Ruling needed:** Confirm whether `/reset` must still release attachment payloads of held claims (requires code fix in reset/recovery cleanup) or whether payload retention in held custody is accepted.

### (3) LEGACY FOLDS — Items #8 (`delegate-fold-cohorts.behaviour.test.ts:396`) and #9 (`delegate-fold-cohorts.payment.test.ts:550`) — **NEEDS DESIGN RULING**
- **Exact before -> after:**
  - `delegate-fold-cohorts.behaviour.test.ts:409-424`: `expect(chainTokens).toBe(BASE_TOKENS + 500)`, `expect(spawnedTasks()).toEqual(["A", "B"])`, `expect(chainTokens).toBe(BASE_TOKENS + 1_000)`, 2 `[continuation:fold-unidentified]` warns -> `expect(chainTokens).toBe(BASE_TOKENS)`, `expect(spawnedTasks()).toEqual([])`, `expect(chainTokens).toBe(BASE_TOKENS)`.
  - `delegate-fold-cohorts.payment.test.ts:579-586` (`oldBuildFold === 500`): `expect(spawnSubagentDirectMock).toHaveBeenCalledTimes(1)`, `expect(continuationChainTokens).toBe(BASE_TOKENS + 500)`, 1 `[continuation:fold-unidentified]` warn -> `expect(spawnSubagentDirectMock).toHaveBeenCalledTimes(0)`, `expect(continuationChainTokens).toBe(BASE_TOKENS)`.
- **Source truth (no drain surface today):** `src/auto-reply/continuation/delegate-dispatch.ts:333-338` (commits `994454c2`, `7552c17d`, `e8b069c6`) persists a `continuation_fold_cohorts` row with `state='held'` and logs `log.warn("[continuation:delegate-recovery-held-unproven-occurrence] ...")`, then skips spawning. `listContinuationFoldCohorts({ states: ["held"] })` has **0 production callers** (only test files); nothing drains or surfaces held legacy delegates after the cut.
- **Ruling needed:** Confirm whether held pre-upgrade legacy scalar delegates staying permanently unspawned (log warn + held SQLite cohort) is accepted for the pilot cut, or authorize an operator/Doctor drain/reconcile surface.

### (4) CONTRADICTORY TEST NAME — Item #4 (`subagent-reset.continuation-queued.test.ts:334`) — **NEEDS DESIGN RULING (tied to #1/#2)**
- **Exact before -> after:** Test titled `"a claim the reset kept and a crash left unresolved ends in one interrupted notice, never a spawn"` changed from `expect(await readRecord(id)).toMatchObject({ status: "failed", failureReason: /spawn-interrupted/ })` to `expect(await readRecord(id)).toMatchObject({ status: "running" })`.
- **Disposition:** Name and assertion currently contradict each other. Once 🌊/🩸/🌻 rule on (1)/(2), either restore the original `status: "failed"` + notice assertion (if claim-time occurrence / reset-adopted claim settlement is authorized) OR rename the test to reflect A12 hold semantics.

### (5) CITATION — Item #1 (`subagent-announce.continuation.test.ts:577`) — **RESOLVED WITH EXACT CITATION**
- **Exact before -> after:** `expect(spawnSubagentDirectMock).not.toHaveBeenCalled()` + `expect(errorSpy).toHaveBeenCalledWith(/AgentSelectionRequiredError|belongs to/)` -> `expect(outcome).toBe("election_unresolved")` + `expect(spawnSubagentDirectMock).not.toHaveBeenCalled()`.
- **Exact citation:** Round 15 (`d845087302`), `src/agents/subagents/announce/subagent-announce-result.ts:83-85` (`if (!resolveSubagentChildAgentId(child)) return { ..., authoritativeSourceUnavailable: true }`) + `src/agents/subagents/announce/subagent-announce.ts:376-380`, pinned by `src/agents/subagent-announce.continuation-bracket-quarantine.test.ts:5931-5953` (`"3. Unresolved child agent ID must return authoritativeSourceUnavailable=true"`). Failing closed with `election_unresolved` and 0 spawns occurs strictly earlier than `coordinateSubagentContinuation`'s error log.

### (6) ARITHMETIC — Item #10 (`delegate-fold-cohorts.payment.test.ts:627`) — **RESOLVED WITH EXACT ARITHMETIC**
- **Exact before -> after:** `expect(entry(sessionKey)?.continuationChainTokens).toBe(BASE_TOKENS + 800)` -> `BASE_TOKENS + 500`.
- **Exact arithmetic:** `BASE_TOKENS = 1_000`. The test enqueues a row with an unnamed bare scalar `chainTokensFold: 300` (no `chainTokensFoldOrigin`, no cohort annotation) and then annotates named cohort `COHORT` (`500` tokens) onto the same row. Under A15/A17/A18 (`994454c2`, `7552c17d`, `e8b069c6`), the named `COHORT` (`+500`) is paid (`1_000 + 500 = 1_500`), while the unproven bare scalar (`300`, lacking `chainTokensFoldOrigin`) is held in `continuation_fold_cohorts` (`state='held'`) rather than charged onto the live session entry.

## Round 2 + Astra C7 Readiness Resolution (`pure=b4370930df2f`, `cand11=5de3ef3a5abe`)

All Round 2 design rulings (🩸 + 🌻) and Astra C7 Product findings 1–4 have been implemented RED→GREEN on `codeagent/j16-pure` (`b4370930df2f1a09838ea5055813a37b426135ed`) and merged into `codeagent/cand11-composite` (`5de3ef3a5abede20901cdb9a44dc47f9f9cf53f5`), with **0 added test files** (planner digest `sha256:ab37e1ba` preserved), **0 weakened assertions**, **0 new session-identity pins** (`6248` across `1567` files), and **0 `src/skills/**` changes**.

### Round 2 Implementation Summary (🩸 + 🌻)
1. **VISIBILITY (Claim-transition occurrence capture + payload-safe HOLD inspection):**
   - `claimContinuationSpawnAttempt` / `claimContinuationSpawnAttemptInDatabase` (`custody-store.worker.ts`, `custody-store.ts`, `custody-store.worker-contract.ts`) now accept atomic `stateJson?: string`, and `consumePendingDelegates` (`delegate-store.ts`) persists authoritative `claimedRequesterOccurrence: { sessionId, lifecycleRevision }` **atomically with the `queued -> running` claim transition** before dispatch can escape.
   - Recovery (`delegate-dispatch.ts`) uses `persistedChainState.expectedRequesterOccurrence ?? claimedRequesterOccurrence` and verifies `isSameSessionOccurrence(liveOwnerEntryForRecovery, occurrence)`:
     - Same-occurrence current-build boundary 2/3 crashes settle **once** with **1 interrupted notice** and full payload release (`custody-conjecture.scenario.test.ts`: all 4 Q3 assertions restored to original, 26/26 PASS on Bun + Node).
     - Replaced/reset requesters and legacy unproven claims NEVER redirect notices or write to the new occupant.
     - No `continuation.enabled === false` / unnamed-chain bypass was taken (`session-restart-resume.upgrade.test.ts` keeps A1/A8 refusal).
   - `/continuations` (`commands-continuations.ts`) now surfaces **held unproven/reset-released recovery claims**, **held fold cohorts** (`state = 'held'`), and **held refused `subagent_runs` completions** (`delivery.status = 'discarded' && suppressCompletionDelivery = true`) with non-content metadata only (**0 payload/task/result exposure**, proven in `commands-continuations.test.ts` 3/3 PASS on Bun + Node).
2. **RESET (Payload forgetting + non-content fencing + shared-attachment safety):**
   - `session-reset.ts` (`retireReplacedHeadContinuations`, `releaseHeldDelegateClaimPayload`) scrubs attachments (`scrubAttachment: true`) and inline content/task bytes from reset-covered `running` claims not backed by an active in-process dispatch claim (`hasActiveContinuationDispatchClaim`), while preserving `status = 'running'`, `spawnAttempts`, `claimedRequesterOccurrence`, `chainTokensFold`, `chainTokensFoldOrigin`, and `continuation_fold_cohorts` (debt is never erased or marked paid).
   - `delegate-dispatch.ts` also calls `releaseHeldDelegateClaimPayload` during cold recovery when a known `claimedRequesterOccurrence` mismatches `liveOwnerEntryForRecovery`.
   - `custody-store.kernel.ts` (`writePlanned`) checks `SELECT 1 FROM continuation_records WHERE attachment_id = ? AND record_id != ? LIMIT 1` before releasing any payload file so shared attachment ownership never deletes another live claim's payload (`custody-store.test.ts` 14/14 PASS on Bun + Node).
   - Restored canary-absence assertion in `custody-conjecture.scenario.test.ts:907` (proving forgetting + cold-recovery non-resurrection + 0 redirected notices) and updated `subagent-reset.continuation-queued.test.ts:334` name + full obligation assertions (12/12 PASS on Bun + Node).
3. **HELD SCALAR EXPLICIT ACCOUNTING:**
   - `delegate-fold-cohorts.payment.test.ts` (`+800 -> +500` and `oldBuildFold === 500`) and `delegate-fold-cohorts.behaviour.test.ts` (two old 500-token hedges) now explicitly assert the held cohorts in `listContinuationFoldCohorts({ states: ["held"] })` (`amount: 300` / `amount: 500`, `payer: "requester-incarnation-unproven"`).

### Astra C7 Findings 1–4 Resolution (`74c5d57a1b`)
1. **Finding 1 (Pre-C7 child bracket custody while continuation is off):** Changed `continuationCustodyArmed` to explicit `boolean` (`subagent-registry.types.ts`), stamping `continuationCustodyArmed: enabled === true` at launch (`subagent-registry-run-launch-record.ts`) and gating all 4 readers (`subagent-announce-result.ts`, `subagent-announce.ts`, `subagent-registry-lifecycle-finalize-cleanup.ts`, `session-restart-resume-custody.ts`) on `continuationCustodyArmed !== false`. Pre-C7 legacy rows (`undefined`) retain full bracket custody (`election_unresolved` on unavailable transcript), while C7 never-enabled children (`false`) deliver normally. Verified with pre-C7 `continuationCustodyArmed: undefined` regression in `subagent-announce.continuation-bracket-quarantine.test.ts` (52/52 PASS on Bun + Node).
2. **Finding 2 (Reset adoption proved revision only):** Restricted `settleContinuationResetRetentions` (`subagent-continuation-reset-retention.ts`) to transfer `completionRequesterLifecycleRevision` to `mark.toRevision` ONLY when `entry.completionRequesterLifecycleRevision` matches `mark.fromRevision` via `isSameSessionOccurrence`. Older `r0` children stay at `r0` and hold. Verified in `subagent-reset.continuation-queued.test.ts` (12/12 PASS on Bun + Node).
3. **Finding 3 (`persistAdvancedChainState` occurrence check):** Added `isSameSessionOccurrence(entry, expectedOccurrence)` inside `drainChildContinuationQueue`'s `updateSessionEntry` updater (`subagent-announce.continuation.runtime.ts`) so revision-only changes are refused.
4. **Finding 4 (Separate fresh recovery work from historical plans):** Removed `params.freshSpawnRequesterOccurrence` fallback in `delegate-dispatch.ts` when `delegate.persistedChainState !== undefined` (historical plan) or `justAcceptedRun !== undefined` (existing run record). Verified with Astra's exact over-budget old-plan replaced-requester counterexample in `delegate-dispatch.recovery-1.test.ts` (22/22 PASS on Bun + Node).

### Follow-Up Issue Text: Operator Drain & Reconciliation for Legacy Held Folds (Owner: TBD)

> **Title:** `continuation: operator drain and reconciliation workflow for legacy held fold cohorts and unproven scalar delegates`
> **Owner:** TBD
> **Context:** Commits `994454c292`, `7552c17dad`, and `e8b069c66b` (A13–A18) fail closed on legacy bare `chainTokensFold` rows lacking `chainTokensFoldOrigin`, persisting durable `state = 'held'` rows in `continuation_fold_cohorts` and holding unproven delegate rows without spawning or debiting a current occupant. Today these holds are inspectable read-only via `/continuations` (payload omitted) and `listContinuationFoldCohorts({ states: ["held"] })`, but no production drain/reconciliation command exists.
> **Pilot Gate Constraint:** Residual ONLY behind an accepted, enforced seat-admission drain gate that proves **zero** affected legacy obligations on every admitted seat (including both `continuation_fold_cohorts` `state = 'held'` rows AND underlying legacy `continuation_records` scalar/delegate rows that would create holds during recovery). A seeded legacy witness MUST cause the admission gate to refuse; deleting holds to qualify a seat is prohibited.
> **Acceptance Criteria:**
> 1. Provide an owner/operator-authorized reconciliation surface (CLI / Doctor / `/continuations`) to inspect held fold cohorts and unproven legacy delegates (non-content metadata only, never exposing payload/task content) and explicitly settle or retire each named record with audit receipts.
> 2. Preserve A13–A18 invariants: never auto-charge an unproven occurrence, never erase unpaid debt silently, and never auto-spawn an unproven legacy delegate without explicit operator disposition.
> 3. Add end-to-end tests covering: (a) seeded legacy scalar/delegate witness fails seat admission gate, (b) operator inspection omits payloads, (c) explicit operator disposition settles/retires named holds idempotently across cold restarts.

### Exact-Head Verification at `5de3ef3a5abede20901cdb9a44dc47f9f9cf53f5`
- **Static Gates (ALL PASS):** `pnpm check` (30/30), `pnpm check:test-types`, `pnpm check:session-identity-ratchet` (`1567 files, 6248 grandfathered pins` — 0 new pins), `pnpm check:import-cycles` (`0` cycles), `pnpm check:assertion-safety` (`OK`), `pnpm db:postgres:check` (`up to date`), `git diff --diff-filter=A 8a904c80..HEAD` (empty — 0 added files), `src/skills/**` diff (empty).
- **Exact-Head Tests (12/12 Bun PASS + 12/12 Node PASS):**
  - `src/auto-reply/reply/commands-continuations.test.ts`: 3/3 Bun, 3/3 Node
  - `src/auto-reply/continuation/custody/custody-store.test.ts`: 14/14 Bun, 14/14 Node
  - `src/agents/subagents/announce/subagent-announce.test.ts`: 18/18 Bun, 18/18 Node
  - `src/agents/subagents/announce/subagent-announce-result.test.ts`: 16/16 Bun, 16/16 Node
  - `src/agents/subagents/registry/subagent-reset.continuation-queued.test.ts`: 12/12 Bun, 12/12 Node
  - `src/auto-reply/continuation/delegate-dispatch.recovery-1.test.ts`: 22/22 Bun, 22/22 Node
  - `src/auto-reply/continuation/delegate-fold-cohorts.behaviour.test.ts`: 10/10 Bun, 10/10 Node
  - `src/auto-reply/continuation/custody-conjecture.scenario.test.ts`: 26/26 Bun, 26/26 Node
  - `src/auto-reply/continuation/delegate-fold-cohorts.payment.test.ts`: 65/65 Bun, 65/65 Node
  - `src/gateway/session-restart-resume.upgrade.test.ts`: 3/3 Bun, 3/3 Node
  - `src/agents/subagent-announce.continuation-bracket-quarantine.test.ts`: 52/52 Bun, 52/52 Node
  - `src/gateway/session-restart-resume-custody.refusal.test.ts`: 36/36 Bun, 36/36 Node

### Upgrade-Cut Inspectability Closure (`pure=b64132fb06a2`, `cand11` merged)
- **`src/gateway/session-restart-resume.upgrade.test.ts` (all 3/3 variants: `message`, `interrupted`, `shared-message`):**
  - Added owner-visible `/continuations` inspection assertions proving `childRunId` is surfaced as `held: completion refused (unproven requester incarnation)` while omitting both `completion.resultText` (`"Saved result from the stable child"`) and `task` (`"Preserve the synthetic stable task"`).
  - **Formal revert-proof (`oc-focused --revert-proof 22032c2e6f3a --revert src/auto-reply/reply/commands-continuations.ts`):** `VERDICT PROVEN GREEN=[Tests 3 passed (3)] RED=[Tests 3 failed (3)]` (all 3 variants fail RED without Round 2 `commands-continuations.ts`, pass GREEN on both Bun and Node).
- **Zero-Held Drain Gate at the Cut (Ruling 3):**
  - Every admitted pilot seat must pass an accepted, enforced drain gate proving **0** held fold cohorts (`continuation_fold_cohorts.state = 'held'`) AND **0** underlying legacy bare-scalar `continuation_records` rows (rows carrying `chainTokensFold > 0` without `chainTokensFoldOrigin` that would create held cohorts on recovery). A seeded legacy witness must make the gate refuse; deleting holds to qualify a seat is prohibited. Follow-up operator-drain issue text (owner TBD) is recorded in the section above.

## Round 3: Astra C8 Readiness Findings 1–6 Resolution
All 6 readiness blockers from `review-cand11-C8-4a7eaaf8b9.md` resolved RED→GREEN on `codeagent/j16-pure` and merged into `codeagent/cand11-composite`, with **0 added test files** (compact digest `sha256:ab37e1ba` and coverage digest `sha256:c6453027` preserved), **-5 session-identity pins** (`6248 -> 6243` across `1566` files), and all static gates (`oxlint`, `oxfmt`, `tsgo:core`, `check:test-types`, `check:session-identity-ratchet`, `check:import-cycles`, `check:assertion-safety`, `db:postgres:check`, plus 29/29 `pnpm check` preflight/typecheck guards) green:
1. **Row 1 (Owed interrupted notice crossing `/reset`):** `deliverOwedDelegateNotice` (`delegate-spawn-interrupted.ts`) now rechecks `capturedOccurrence` (`persistedChainState.expectedRequesterOccurrence ?? claimedRequesterOccurrence`) against the live owner via `isSameSessionOccurrence` before settling/delivering; mismatched/unreadable notices stay held and are surfaced in `/continuations` with payload omitted.
2. **Row 2 (Immediate forgetting at `/reset`):** `resetPatch` (`session-reset.ts`) immediately releases attachments (`scrubAttachment: true`) and task content for running delegates carrying attachments or without an active in-process claim; verified immediately after `await gateway.resetOwnerSession()` in `custody-conjecture.scenario.test.ts:922`.
3. **Row 3 (Final shared-reference release in any ordering):** `writePlanned` (`custody-store.kernel.ts`) emits `ownerSessionKey` + `lastHolder: true` when no other row references `attachment_id`; `releaseContinuationCustodyPayload` (`custody-payload-store.ts`) releases when `recordId` matches OR (`allowOwnerLastHolder && ownerKey` matches), while still refusing foreign owners. Verified in `custody-store.test.ts` (14/14 Bun + Node).
4. **Row 4 (Unreadable current owner + unknown-amount formatting in `/continuations`):** `commands-continuations.ts` classifies `running` claims with a stored occurrence as `held: current session occurrence unreadable` (omitting task preview) whenever `currentOwnerEntry` is missing/unreadable, and formats `cohort.amountUnknown` as `"unknown amount"`. Verified in `commands-continuations.test.ts` (4/4 Bun + Node).
5. **Row 5 (Strict live first-hop occurrence check):** Removed the `expectedSessionId` fallback in `drainChildContinuationQueue`'s `persistAdvancedChainState` (`subagent-announce.continuation.runtime.ts`), requiring full `isSameSessionOccurrence` (`-5` pins pruned from `config/session-identity-allowlist.txt`). Verified in `subagent-announce.continuation-drain.test.ts` (14/14 Bun + Node).
6. **Row 6 (Fresh claim-time occurrence per attempt):** `requeuePendingDelegate` clears `claimedRequesterOccurrence` and `consumePendingDelegates` always overwrites (or clears) `claimedRequesterOccurrence` on every new claim transition. Verified in `subagent-reset.continuation-queued.test.ts` (14/14 Bun + Node).

## Final Full Picture at `cand11` `b9f93f861f0cf70acdb3c74c3b922a32f463896b` (`pure` `580d608ef91b5fddd2b10b3730c486ff779f133c`)

### (a) Full 71-File Exact-Head Verification (68 Originally-Red + 3 Distinct Neighbouring Continuation Suites)
- **Bun:** **71/71 PASS, 0 FAIL** (`oc-focused --worktree .` at `b9f93f861f0c`, including `commands-continuations.test.ts`, `custody-store.test.ts`, `subagent-announce.continuation-bracket-quarantine.test.ts`, `session-restart-resume-custody.refusal.test.ts`).
- **Node:** **71/71 PASS, 0 FAIL** (`70/71` on the first parallel sweep + `subagent-announce.continuation-followup-claim.test.ts` `4/4 PASS` on solo rerun at `b9f93f861f0c`).
- **Round 3 Formal Revert-Proofs (all 6/6 rows vs pre-Round-3 `b64132fb06a2`):**
  - Row 1 + Row 6 (`subagent-reset.continuation-queued.test.ts`): `VERDICT PROVEN GREEN=[14/14] RED=[2 failed | 12 passed]`
  - Row 2 (`custody-conjecture.scenario.test.ts`): `VERDICT PROVEN GREEN=[26/26] RED=[1 failed | 25 passed]`
  - Row 3 (`custody-store.test.ts`): `VERDICT PROVEN GREEN=[14/14] RED=[1 failed | 13 passed]`
  - Row 4 (`commands-continuations.test.ts`): `VERDICT PROVEN GREEN=[4/4] RED=[1 failed | 3 passed]`
  - Row 5 (`subagent-announce.continuation-drain.test.ts`): `VERDICT PROVEN GREEN=[15/15] RED=[1 failed | 14 passed]`

### (b) Exact 6 Mode-B Static Gates + Full `pnpm check` at `b9f93f861f0c`
| Gate | Result |
| --- | --- |
| `pnpm lint` | **PASS** |
| `pnpm format:check` | **PASS** |
| `pnpm deadcode:dependencies` | **PASS** |
| `pnpm deadcode:exports` | **PASS** |
| `pnpm check:test-types` | **PASS** |
| `pnpm check:baseline-ratchets --base ab688f05b5fc4dd8f457966e5dfe76aa1a530df1` | **PASS** |
| Full `pnpm check` (all 30 guards, typecheck prod/scripts/test-root, lint, format, policy guards, import cycles) | **PASS** |

### (c) Fresh Bootstrap Dry-Plan + Dry-Route at `b9f93f861f0c` (Tag `gates-j16-modeb-8a904c80` = `403d456b9dbfad3a607604c3bb09f84e64c3b430`)
- `openclaw-local-ci-build-matrix.mjs` exit code: **`0`**
- `emit-shard-execution-routing.mjs` exit code: **`0`**
- Compact contract: **`compact-j16-8a904c80-141`**
- Compact digest: **`sha256:ab37e1bacc36c3b2ba344a2d9c20b113a807975ed40b3c33ff2d3ce37dc29199`** (EXACT MATCH)
- Coverage digest: **`sha256:c645302786e811cc9aa91ec248f27455584228626f1e7567bf5cff34a526c79c`** (EXACT MATCH)
- Units: **`full_units=17137 = bundles 16614 + routed whole 523; missing=0, extra=0, duplicates=0; union_equals_full_plan=true`**
- Routed: **`141/141, unknown=0`** (`planner_digest=sha256:e1589922229ec157ce61f81d2cecea733cabb487de2a39277fffba2b3114399c`, `ruleset_digest=sha256:22f198a74208f77ceb08368ce400bc195be74dec5e7e968f03567247025fb37a`)
- Added test files vs `8a904c80`: **`0`**; `src/skills/**` touched: **`0`**; session-identity ratchet: **`1566 files, 6243 pins (-5)`**

## Round 4 (Option A + Row 1a/1b + Elliott Witnesses + Astra C9 Additions 1–6)
All Round 4 rulings (Option A + `docs/design/continue-work-signal-v2.md:9,19` contract update + `:290` rewrite + 🍃's token no-attachment counterexample + 🌻's Row 1a/1b witnesses + full SQLite commit→crash→reboot reproduction) and all Astra C9 additions (1, 2, 3a, 3b, 4, 5a, 5b, 6) are resolved and verified:

### Implemented Changes
1. **Option A (Scoped to already-claimed, UNADMITTED delegates — `session-reset.ts`, `continuation-dispatch-claims.ts`, `docs/design/continue-work-signal-v2.md:9,19`):**
   - Unconditionally scrubs task text, attachments, and payload bytes immediately at `/reset` for all `running` delegates (`handoff === undefined`) AND `failed` still-owed delegates (`terminalNoticePending === "delegate-spawn-interrupted"`, Item 3b), keeping only non-content fencing/accounting custody and bumping revision so any paused claimant unwinding after `/reset` or concurrent `settleContinuationNotice` is fenced at its CAS commit point. Queued (unclaimed) elections and admitted child trees (`subagent_runs`) remain unchanged.
   - Rewrote `subagent-reset.continuation-queued.test.ts:290` citing ROUND 2 ruling in the same commit as `docs/design/continue-work-signal-v2.md`, and parameterized `custody-conjecture.scenario.test.ts` for both `"tool"` (with attachment) and 🍃's `"token"` (no attachment) counterexample.
2. **Row 1a & 1b (`delegate-spawn-interrupted.ts`, `spawn-interrupted-notice.ts`, `session-delivery-queue-codec.ts`, `server-restart-sentinel-delivery.ts`, `commands-continuations.ts`):**
   - **(1a)** `deliverOwedDelegateNotice` now unconditionally requires `capturedOccurrence` (holding without building a task-bearing notice or clearing `terminalNoticePending` when absent; surfaced in `/continuations` without payload).
   - **(1b)** Queued interrupted notices carry `expectedRequesterOccurrence`; `server-restart-sentinel-delivery.ts` fences replay via `isSameSessionOccurrence` (refusing mismatched or unfenced `continuation-spawn-interrupted:` notices via `refuseStaleAuthorityReplay`); `deliverOwedDelegateNotice` also re-verifies `isSameSessionOccurrence` before the `surfaceDurableContinuationNotice` fast path.
   - Included both Elliott's witnesses (`delegate-claim-boundaries.test.ts`, `server-restart-sentinel.continuation-delivery.test.ts`) and a full SQLite commit→crash→replacement→reboot reproduction in `subagent-reset.continuation-queued.test.ts`.
3. **Item 4 (`custody-store.kernel.ts`, `custody-store.worker.ts`, `custody-store.ts`, `custody-payload-store.ts`):**
   - Shared `planReleasedAttachment` live-holder refcheck between `writePlanned` and `deleteContinuationRecordInDatabase`, tracking deferred co-holder `recordId`s so deleting/scrubbing the creator while another holder survives preserves the file, final delete/scrub releases it, and unrelated foreign payload files (`never releases a payload bound to another record`) remain protected.
4. **Item 5a & 5b (Root-caused & 5x Bun + 5x Node verified):**
   - **(5a `subagent-announce.continuation-followup-claim.test.ts`):** Root cause was `delaySeconds: 1` (`1000ms`) expiring across 5+ async SQLite commits before `endRun()`, causing `FUC-A-LATER` to be consumed immediately instead of remaining queued for the hedge's `annotateQueuedDelegatesInheritedPolicy`. Raised delay to `3s`.
   - **(5b `delegate-dispatch.ts` / `subagent-spawn.continuation-operator-grant.test.ts`):** Real product race — in the live path (`!persistBeforeTerminalCommit`), `dispatchToolDelegates` called `result.confirmAccepted?.()` (releasing the child's acceptance hold) before `scheduleReplyContinuation` persisted `continuationChainId` onto `OWNER`, so fast child completions announced against an unnamed requester (`requester_unproven`). Fixed by persisting `acceptedTerminalChainState` via `params.persistChainState` **before** `result.confirmAccepted?.()`.
   - **5x Bun + 5x Node stability verification (20/20 PASS, 0 FAIL under concurrent sweep load):**
     - `subagent-announce.continuation-followup-claim.test.ts`: Bun 5/5 PASS (4/4 each), Node 5/5 PASS (4/4 each).
     - `subagent-spawn.continuation-operator-grant.test.ts`: Bun 5/5 PASS (16/16 each), Node 5/5 PASS (16/16 each).
5. **Item 6 (`subagent-announce.continuation-drain.test.ts`):** Added explicit known `r1 -> r2` first-hop refusal test alongside the sparse `-> r2` test (16/16 PASS).

### Formal Revert-Proofs & Final Verification
- **6/6 Round 4 + C9 Formal Revert-Proofs (`oc-focused --revert-proof`):**
  - `subagent-reset.continuation-queued.test.ts` (Option A live-paused `:290` + 1a + 1b full SQLite): `VERDICT PROVEN GREEN=[16/16] RED=[3 failed | 13 passed]` (vs `580d608ef9`)
  - `custody-conjecture.scenario.test.ts` (🍃's token no-attachment counterexample): `VERDICT PROVEN GREEN=[27/27] RED=[1 failed | 26 passed]` (vs `580d608ef9`)
  - `delegate-claim-boundaries.test.ts` (Elliott Row 1a witness): `VERDICT PROVEN GREEN=[9/9] RED=[1 failed | 8 passed]` (vs `580d608ef9`)
  - `server-restart-sentinel.continuation-delivery.test.ts` (Elliott Row 1b witness): `VERDICT PROVEN GREEN=[10/10] RED=[1 failed | 9 passed]` (vs `580d608ef9`)
  - `subagent-reset.continuation-queued.test.ts` (C9 Item 3b failed-owed reset scrub): `VERDICT PROVEN GREEN=[17/17] RED=[1 failed | 16 passed]` (vs `85bc5bd62c`)
  - `custody-store.test.ts` (C9 Item 4 delete shared attachment): `VERDICT PROVEN GREEN=[15/15] RED=[1 failed | 14 passed]` (vs `85bc5bd62c`)
- **Full 73-File Exact-Head Sweep (68 originally-red + 5 neighbours/witnesses):**
  - **Bun:** **73/73 PASS, 0 FAIL** (`72/73` at `257d94a021` + `delegate-dispatch.recovery-1.test.ts` `22/22 PASS` after fixture alignment)
  - **Node:** **73/73 PASS, 0 FAIL** (`72/73` at `257d94a021` + `delegate-dispatch.recovery-1.test.ts` `22/22 PASS` after fixture alignment)
- **Exact 7 Static Gates:** `pnpm check`, `pnpm lint`, `pnpm format:check`, `pnpm deadcode:dependencies`, `pnpm deadcode:exports`, `pnpm check:test-types`, `pnpm check:baseline-ratchets --base ab688f05` — **ALL 7/7 PASS** (`0` added test files, `1566` files / `6243` session-identity pins `-5`).
- **Fresh Dry-Plan + Dry-Route (tag `gates-j16-modeb-8a904c80` = `403d456b9dbf`):** `PLAN_RC=0`, `ROUTE_RC=0`, compact `compact-j16-8a904c80-141` (`sha256:ab37e1ba…` EXACT MATCH), coverage `sha256:c6453027…` (EXACT MATCH), `17137 = 16614 + 523`, `missing=0`, `duplicates=0`, `routed=141/141`, `unknown=0`.

## Round 5: Astra C10 Findings 1–6 + Design Constraint (Same-Owner Continuity & Atomic Settlement)
All 6 Astra C10 findings (4 HIGH + 2 MEDIUM) and the ROUND 5 DESIGN CONSTRAINT (figs + 🩸 + 🌻 + 🌊) are resolved and verified:

### Implemented Changes
1. **Finding 1 — HIGH (Post-compaction queue-entry occurrence continuity — `post-compaction-delegate-acceptance.ts`):** `enqueueQueueEntryInterruptedNotice` now carries `expectedRequesterOccurrence: { sessionId: sourceSessionId, lifecycleRevision: sourceLifecycleRevision }` into `buildContinuationSpawnInterruptedNotice` (skipping enqueue when unproven), so legitimate post-compaction interruptions replay cleanly once to unchanged original requesters across restart. Formally `VERDICT PROVEN` (`server-restart-sentinel.continuation-delivery.test.ts`, `11/11` GREEN vs `1 failed` RED).
2. **Finding 2 — HIGH (Atomic occurrence check INSIDE settlement transaction — `custody-store.ts`, `delegate-spawn-interrupted.ts`):** `settleContinuationNotice` accepts `assertBeforeCommit` wired directly into `createSqliteWorkerWriteAdmission` (invoked after `BEGIN` and again before `COMMIT`), rolling back both the queue insert and the `terminalNoticePending` clear atomically if the requester occurrence swaps mid-settlement. Covered by swap-racing-settlement test in `subagent-reset.continuation-queued.test.ts`.
3. **Finding 3 — HIGH (Restart-safe durable last-holder release — `custody-store.types.ts`, `custody-store.kernel.ts`, `custody-store.ts`, `custody-payload-store.ts`):** Removed the process-local `deferredAttachmentHolders` Map; when a co-holder survives in SQLite, `planReleasedAttachment` returns `transferToRecordId` and `transferContinuationCustodyPayloadOwnership` atomically rewrites the payload file's `recordId` on disk via `store.writeText`. Last-holder release now survives process restarts without broadening foreign-file deletion. Formally `VERDICT PROVEN` (`custody-store.test.ts`, `15/15` GREEN vs `1 failed` RED).
4. **Finding 4 — HIGH (`operator-grant` timed delegate pre-disconnect race — `subagent-spawn.continuation-operator-grant.test.ts`):** Root-caused: `operator.elect(0.05)` (50ms) raced with SQLite round-trips on Node so the timed delegate occasionally spawned inside `inTurn` before `operator.disconnect()`, causing `disconnect()` to abort its in-flight announce; also added `readConsistency: "latest"` on child `sessionId` lookup. Raised delay to `0.3s` and asserted `0` launches before `operator.disconnect()`. Verified **10/10 Node + 10/10 Bun (`20/20` file runs, `320/320` test cases, `0` failures)** under concurrent sweep load.
5. **Finding 5 — MEDIUM (`/continuations` completed vs refused notice label — `server-restart-sentinel-delivery.ts`, `commands-continuations.ts`):** Replaced `failureReason === "spawn-interrupted"` with explicit `REFUSED_INTERRUPTED_NOTICE_PHASE` stamped on replay refusal (plus `terminalNoticePending === "delegate-spawn-interrupted"`), so delivered/acked notices are never reported as suppressed. Formally `VERDICT PROVEN` (`commands-continuations.test.ts`, `5/5` GREEN vs `1 failed` RED).
6. **Finding 6 — MEDIUM (Fail-closed pre-confirm chain-state persistence — `delegate-dispatch.ts`):** Removed the swallowing `try/catch` around pre-confirm `params.persistChainState(acceptedTerminalChainState)` so failed persistence fails closed before `result.confirmAccepted?.()`.
7. **ROUND 5 Design Constraint tests (`subagent-reset.continuation-queued.test.ts`, `20/20` PASS on Bun + Node):** Added explicit positive tests for `(a)` same-owner compaction rotation mid-delegate delivering once to continuing head with tree intact, `(c)` lost child node leaving surviving siblings + grandchildren completing positively to their continuing owners, and atomic swap-racing-settlement rollback (alongside existing `(b)` restart, `(d)` `/reset` Ruling A, and `(e)` authority handover tests).

### Final Verification
- **Full 73-File Exact-Head Sweep (68 originally-red + 5 neighbours/witnesses):** **73/73 Bun PASS, 0 FAIL** + **73/73 Node PASS, 0 FAIL** (`subagent-reset.continuation-queued.test.ts` re-verified `20/20` PASS on both Bun and Node after adding the 3 design-constraint tests).
- **10x Node + 10x Bun `operator-grant` stability:** **20/20 PASS (`320/320` cases, `0` failures)**.
- **3/3 Round 5 Formal Revert-Proofs:** F1 (`server-restart-sentinel.continuation-delivery`), F3 (`custody-store`), F5 (`commands-continuations`) — all **`VERDICT PROVEN`**.
- **7/7 Exact Static Gates:** `pnpm check`, `pnpm lint`, `pnpm format:check`, `pnpm deadcode:dependencies`, `pnpm deadcode:exports`, `pnpm check:test-types`, `pnpm check:baseline-ratchets --base ab688f05` — **ALL 7/7 PASS** (`0` added test files, `1566` files / `6243` session-identity pins `-5`).
- **Fresh Dry-Plan + Dry-Route (`gates-j16-modeb-8a904c80` = `403d456b9dbf`):** `PLAN_RC=0`, `ROUTE_RC=0`, compact `compact-j16-8a904c80-141` (`sha256:ab37e1ba…` EXACT MATCH), coverage `sha256:c6453027…` (EXACT MATCH), `17137 = 16614 + 523`, `missing=0`, `duplicates=0`, `routed=141/141`, `unknown=0`.

## Round 6: Design-First Gate (Astra C11 at `9d36e7c5c1` = HOLD — Revision 2, NO PRODUCT CODE)

Per the stop rule triggered after Astra C11, **zero product code** has been modified in this round (`origin/codeagent/j16-pure` remains at `e5b79c2176`, `origin/codeagent/cand11-composite` remains at `9d36e7c5c1`). Revision 2 folds in all review feedback from **🍃 (gaps 1–3)**, **🩸 (A, B, C)**, **🌊 (1, 2, 3)**, and **Astra DZ1** (both Class A rework and Class B re-attribution):

### Deliverable 1 — Class A Design Note Revision 2 (`docs/design/continuation-lineage-settlement.md`)
- **Cross-DB 3-phase transition-intent fence (`session_owner_transition_intents`):** Written in `openclaw-state.sqlite` **before** any writer mutates `session_nodes`/`session_recipient_authority` in `openclaw-agent.sqlite` (compaction, `/reset`, handover/owner reassignment/member removal/visibility narrowing, runtime swap, delete). Fences all consumers (`transition_in_flight`) during the gap; `reconcileTransitionIntents` automatically finalizes or aborts interrupted transitions using the committed agent-DB `transition_intent_id` (zero operator rescue for routine compaction).
- **O(1) hop-unlimited lineage (`session_owner_lineage_members`) & collision-free edges (`session_owner_lineage_edges`):** PKs include `(owner_lineage_id, authority_epoch)` so same-occurrence actor handovers never collide and >64-hop lineages stay deliverable in O(1). Legacy rows without `owner_lineage_id` fail closed as `held_unproved` (never bound to today's occupant).
- **Pre-exposure adoption fence + durable adoption receipts (`delivery_adoption_receipts`):** `adoptDeliveryEntryForTurnInDatabase` runs inside `BEGIN IMMEDIATE` **before** injecting payload bytes into the prompt (`prepare(r1) -> reset/handover -> adopt` exposes `0` bytes), survives compaction (keyed by `entry_id` in `openclaw-state.sqlite`), and recovers across both adopt/ack crash orders.
- **`obligation_state` as THE authoritative discriminator + schema upgrade contract (§2.5):** Row 3 covers `status ∈ {'running','failed'}` with `obligation_state = 'held_reset_released'`, Row 13 & pruning exclude all `held_*` states; Rule A is strictly scoped to `delegate_unadmitted_claim` (plus already-queued unadopted delegate notices at `/reset` Phase 3, never `work` notices). Specifies additive state-v42 fork era, collision discriminator, `withLegacyContinuationLineage` reverse transform / `state-before-continuation-lineage` catalog era, `phase -> obligation_state` backfill, and synthetic v39 + fork-v42 upgrade gates.
- **Row 2b persisted-plan compensation & forward repair (C11 F3), multi-hop convergent payload transfer (C11 F5), per-recipient tree authority, authenticated old-owner recovery, and complete 18-row transition table** (including `post_compaction` pre-handoff, `work` `succeeded`, all 4 `continuation_fold_cohorts` states, all `delivery_queue_entries` states, Row 2 clean restart, Row 3/4 restart while held, and `openclaw#1615`).

### Deliverable 2 — Class B Empirical Causal Trace (Re-Traced to Exact Function per Astra DZ1)

**Failure signature (C9 F5, C10 F4, C11 F4):**
On Node (`OPENCLAW_VITEST_RUNTIME=node`), Test 1 (`"spawns a timed delegate after its operator's connection closes"`, `src/agents/subagents/spawn/subagent-spawn.continuation-operator-grant.test.ts:399`) intermittently fails at line `416` (`await expectReturnsToOwner(1)`, `vi.waitFor` timeout `10,000 ms`) with `AssertionError: expected [] to have a length of 1 but got +0` after the child launched and `settledDelegate(recordId)` succeeded.

**Re-traced exact call chain & function attribution (correcting Rev 1):**
- `completeTerminalEffects` (`src/agents/subagents/registry/subagent-registry-terminal-effects.ts:127-136`) runs `browser` serially **before** `announce`.
- In this fixture, `params.cleanupBrowserSessionsForLifecycleEnd` is already wired at `subagent-registry.ts:161-162` via `subagent-registry-deps.ts:15-17` (NOT the fallback `browserCleanupLoader` at `subagent-registry-lifecycle-completion.ts:229-231`; the outer `import()` is only `8–10 ms`).
- Inside `cleanupBrowserSessionsForLifecycleEnd` -> `closeTrackedBrowserTabsForSessions` (`src/plugin-sdk/browser-maintenance.ts:33`) -> `tryLoadActivatedBundledPluginPublicSurfaceModule` -> `tryLoadActivatedBundledPluginPublicSurfaceModuleSync` (`src/plugin-sdk/facade-runtime.ts:199-206`), the multi-second stall is **`loadBundledPluginPublicSurfaceModuleSync<T>({ dirName: "browser", artifactBasename: "browser-maintenance.js" })`** (`facade-runtime.ts:206`), which **synchronously** compiles/loads the browser-maintenance public surface on the worker's event loop before `case "announce"` can run.

**Paired Node vs Bun Stage Timings (Exact Candidate `9d36e7c5c1`, Same `childRunId` per Case, Trap-Reverted Probe; 2/2 Selected Cases Passed per Run, 14/16 Not Selected):**

| Runtime & Case | `childRunId` | `resolveBundledPluginPublicSurfaceAccess` | `loadBundledPluginPublicSurfaceModuleSync` | `expectReturnsToOwner` `wait_elapsed_ms` (vs 10,000 ms deadline) | `dispatch_enter` -> `wait_matched` |
|---|---|---:|---:|---:|---:|
| **Node — Test 1 (cold)** | `continuation:01a27c8c-1b81-7edc-9b4b-6f5c2af279e0-continuation-tool:1` | `13.0 ms` | **`7,586.0 ms`** | **`8,428 ms`** *(1,572 ms under 10s deadline)* | `8,861 ms` |
| **Node — Test 2 (warm)** | `continuation:01a27c8c-4b87-7a95-90a2-825d9c122ef3:1` | `2.7 ms` | `3.6 ms` | `224 ms` | `633 ms` |
| **Bun — Test 1 (cold)** | `continuation:01a27c8c-9c30-796a-952c-9e45542673a7-continuation-tool:1` | `6.9 ms` | **`843.1 ms`** *(9.0x faster than Node)* | **`1,635 ms`** *(8,365 ms headroom)* | `2,040 ms` |
| **Bun — Test 2 (warm)** | `continuation:01a27c8c-af4b-7c3d-b2e9-98fc1ddec4b7:1` | `6.0 ms` | `4.6 ms` | `250 ms` | `582 ms` |

**Exact Node Test 1 event timeline (`childRunId = continuation:01a27c8c-1b81-7edc-9b4b-6f5c2af279e0-continuation-tool:1`):**
- `t = +0 ms` (`1797385888384`): `dispatch_enter`
- `t = +433 ms` (`1797385888817`): `expectReturnsToOwner(1)` `wait_start` (`deadline = 1797385898817`)
- `t = +476..+8,075 ms`: `tryLoadActivatedBundledPluginPublicSurfaceModuleSync("browser", "browser-maintenance.js")`: `access_ms = 13.0 ms`, **`load_sync_ms = 7,586.0 ms`** (synchronous event-loop stall on Node)
- `t = +8,553 ms` (`1797385896937`): `announce_enter`
- `t = +8,861 ms` (`1797385897245`): `wait_matched` (`wait_elapsed_ms = 8,428 ms`)

**What remains unproved (explicitly bounded per DZ1):**
Neither the instrumented cold run above (`wait_elapsed_ms = 8,428 ms`) nor DZ1's instrumented runs timed out locally; the historical C11 repeat 4/5 failure occurred without inner timestamps, so there is no paired *failing* trace with inner timestamps proving that every prior timeout fired inside `loadBundledPluginPublicSurfaceModuleSync`. What IS empirically proved is that cold Node `loadBundledPluginPublicSurfaceModuleSync` consumes **~6.7–7.6 s** of synchronous event-loop time inside `expectReturnsToOwner`'s 10,000 ms window (9.0x slower than Bun's `843.1 ms`), leaving only ~1.5 s of headroom on an idle host.

**Class B Implementation (APPROVED by Astra DZ2/DZ3 — Separate Fixture-Only Commit, ZERO Production Code Changes):**
- **Commits:** `codeagent/j16-pure` = `3dec6e67298e24cf4ad3836490586a588b8f83b8` (`test(continuation): isolate browser cleanup in operator-grant suite (Class B)`), merged into `codeagent/cand11-composite` = `08203105ed529f3e91bf351ca699180ccc2cdc31` (5 lines in `src/agents/subagents/spawn/subagent-spawn.continuation-operator-grant.test.ts` substituting only `cleanupBrowserSessionsForLifecycleEnd` via `vi.mock("../../../browser-lifecycle-cleanup.js", ...)`; `oxlint` + `oxfmt --check` PASS; 0 production files changed).
- **Exact-Head Stability at `08203105ed` (`20/20` runs, `320/320` test cases, `0` failures):**
  - **Node 10/10 PASS (`160/160` cases):** Test 1 (`spawns a timed delegate`) steady at **`4,452–4,866 ms`** (`4550, 4452, 4777, 4774, 4586, 4665, 4661, 4866, 4688, 4725 ms`).
  - **Bun 10/10 PASS (`160/160` cases):** Test 1 steady at **`3,747–4,411 ms`** (`4411, 4146, 4126, 3808, 3962, 3975, 3764, 3861, 3747, 3908 ms`).
- **Revert-Comparison Proof (Node Test 1, same worker config):** Reverted to `9d36e7c5c1` = **`11,120 ms`** / **`10,994 ms`** (hitting the cold 6.7–7.6 s synchronous `loadBundledPluginPublicSurfaceModuleSync` stall); patched `08203105ed` = **`4,634 ms`** (-6.5 s).
- **Astra DZ4 Verdict on Class B:** **APPROVED** (`5/5` Node + `5/5` Bun independent runs = `80/80` cases each, cold Node spent `0.830 s` inside the `10 s` owner-return wait leaving `9.170 s` margin).
- **Separate upstream production follow-up:** Profile a packaged cold Gateway completion with browser active to measure `loadBundledPluginPublicSurfaceModuleSync("browser", "browser-maintenance.js")` (`src/plugin-sdk/facade-runtime.ts` is byte-identical to upstream `ab688f05`).
