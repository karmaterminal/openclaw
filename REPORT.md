# J13 upstream absorb scout — 2026-12-07

## Scope and exact refs

Read-only merge probe for openclaw/openclaw#129388. No conflict resolutions, product edits, Mode-B dispatch, deployment, PR, or presentation-ref push occurred. The only committed artifact from this lane is this report. `src/skills/**` has zero fork-side paths since the merge base and zero textual conflicts; a future absorb must preserve that cardinal rule.

| Named-ref category | Ref                                                              | Full SHA and identity                                                                                                                      |
| ------------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Product/base       | `karmaterminal/openclaw:codeagent/85651-upstream-1ba243c8-gates` | `a329243bd1aa4e8677517a5eaf4a67aa30ca8647`; local HEAD = origin tracking = `git ls-remote origin` at probe start                           |
| Safe lane          | `karmaterminal/openclaw:codeagent/j13-scout-2026-12-07`          | `a329243bd1aa4e8677517a5eaf4a67aa30ca8647` before report; local = server after publishing unchanged branch; report commit follows this SHA |
| CI/workflow        | N/A                                                              | Scout forbids Mode-B                                                                                                                       |
| Presentation       | `karmaterminal/openclaw:codeagent/85651-upstream-1ba243c8-gates` | `a329243bd1aa4e8677517a5eaf4a67aa30ca8647`; read-only, local = tracking = server                                                           |
| Docs/proof         | `REPORT.md` on safe lane                                         | Base `a329243bd1aa4e8677517a5eaf4a67aa30ca8647`; report commit is recorded in `output.md` and COMPLETE after push                          |
| Upstream target    | `openclaw/openclaw:main`                                         | `8695ff13fb513388bbd2c66b630fab11cbea1163`; local `upstream/main` = server `ls-remote` at probe start                                      |
| Prior jump         | J12 `352f56029d`                                                 | `352f56029dc95c60149ab4aaa127226a861d0b3d` (historical context, not this merge base)                                                       |

Exact merge base: `5a3e6b1cb09bb886c4f9760d5d155353131e823a` (2026-11-22). Upstream added 7,139 commits from this base. The intermediate candidate for a staged absorb is `d31aefeac1a121ecabce3f1304ad7efb039c7c80` (upstream ancestor, 2026-11-29 23:58 UTC).

## Probe and measurement

Fresh worktree: `/tmp/openclaw-j13-scout-2026-12-07.MlOTGf`, scratch branch above. The first merge attempt stopped before conflicts because the fork's `blob:none` promisor could not supply an upstream blob. Its partial worktree changes were reset to the known clean scratch HEAD. Retrying with a command-local promisor URL override to `openclaw/openclaw` supplied the object; no shared Git configuration changed:

```bash
git -c remote.origin.url=https://github.com/openclaw/openclaw.git \
  -c rerere.enabled=false merge --no-commit --no-ff 8695ff13fb513388bbd2c66b630fab11cbea1163
git diff --name-only --diff-filter=U
git merge --abort
```

The retry produced **149 conflicted paths** and **3,137 `<<<<<<<` markers**. The generated protocol predicates file alone contributes 2,729 markers. Modify/delete conflicts have zero textual markers and are still counted as paths. The table below is from the unresolved index before abort; the worktree is clean after abort. A marker means a `<<<<<<<` conflict block, not a unique semantic decision.

| Area                    | Conflicted paths | Textual markers |
| ----------------------- | ---------------: | --------------: |
| `config`                |                2 |               2 |
| `docs`                  |                5 |              57 |
| `extensions/autoreview` |                1 |               1 |
| `extensions/codex`      |                3 |               4 |
| `extensions/config`     |                1 |               1 |
| `extensions/xai`        |                1 |               1 |
| `packages`              |                1 |            2729 |
| `root`                  |                1 |               2 |
| `scripts`               |                2 |               3 |
| `src/agents`            |               41 |              71 |
| `src/auto-reply`        |               25 |              36 |
| `src/cli`               |               15 |              20 |
| `src/commands`          |                1 |               4 |
| `src/config`            |                7 |              10 |
| `src/daemon`            |                1 |               1 |
| `src/gateway`           |                4 |               6 |
| `src/infra`             |               11 |              16 |
| `src/sessions`          |                1 |               1 |
| `src/state`             |               19 |             164 |
| `src/status`            |                1 |               1 |
| `test`                  |                6 |               7 |
| **Total**               |          **149** |       **3,137** |

## Feature ownership and effort estimate

The appendix labels each path: **F** means at least one added or removed line on the presentation side directly names `continuation`, `continue_work`, `continue_delegate`, `delegateDispatch`, or `workDispatch`; **G** means a generator or ratchet owns the artifact; **M** means no direct marker in the presentation-side diff. This is a scout classifier, not a merge routing instruction. In particular, a cleanly merged caller can still be semantically wrong, and some M paths may carry independent fork changes.

- **81 F paths** need three-way feature reading. This is the conservative feature-owned conflict list in the appendix. It includes operator authority, subagent completion, reply delivery, session resets, and SQLite schema owners.
- **53 M paths** are mechanical take-upstream _candidates_ after confirming no fork-only contract is lost. The 15 `src/cli/update-cli*` conflicts are the largest obvious cluster outside continuation.
- **15 G paths** should be regenerated or ratchet-pruned from resolved source; their generated bytes are not hand-merge inputs. The database worker inventory is included here.

No conflict is under `src/auto-reply/continuation/`, `src/agents/tools/continue-*`, `src/agents/system-prompt-continuation*`, or `src/infra/continuation-tracer.ts`; most feature risk is at their owners and callers. The feature-marker column in the appendix answers whether the presentation-side diff itself names the continuation feature. Test files remain grouped with their owning area and marked by filename.

## Gate 2.5 — cleanly merged semantic conflicts

The direct import walk started at production files under the four continuation roots named above and intersected their resolved relative imports with upstream-changed paths (merge base → exact upstream SHA), excluding textual conflicts. It found **49 cleanly merged upstream-changed targets**; the import queue is listed below. The following are confirmed high-impact contract changes requiring semantic resolution even though Git did not raise a text conflict:

| Cleanly merged owner:symbol                                                                               | Upstream change and affected feature caller                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/agents/admitted-run-operator-authority.types.ts:AdmittedRunOperatorAuthority`                        | Removed `assertCurrent` and `reauthorize`, added required `grant` and `canonicalIdentity`, and separated invocation lifetime from source facts. `src/auto-reply/continuation/work-operator-continuation.ts` still calls both old methods; `delegate-dispatch-grant.ts` carries the old authority shape. This is a compile and admission semantics break. |
| `src/agents/admitted-run-context.ts:createAdmittedRunOperatorAuthority`                                   | No longer creates a revocation controller or wraps per-use `assertCurrent`; it freezes source facts and normalizes participation ceiling. Re-check the continuation's retained work and delegate grants at the next start, not during admitted work.                                                                                                     |
| `src/gateway/server-plugin-in-process-authority.ts:captureOperatorToolGatewayContinuationContextInternal` | Switched to `prepareGatewayOperatorRunAuthority` and now returns a Promise from `.then(...)` even when it resolves undefined; captured context also changes requester handling. `continue-work-tool.ts` and `work-operator-continuation.ts` use `preparation ? await preparation : undefined`; that pre-await presence check is now inert.               |
| `src/gateway/operator-run-recovery-source.ts:captureQueuedOperatorRecoverySource`                         | Adds `local-owner` and `channel-owner` variants, model-policy failure variants, and participation-ceiling snapshots. `delegate-dispatch-grant.ts` only persists `kind === "gateway"`; confirm intended behavior for newly classified local and channel origins.                                                                                          |
| `src/gateway/operator-run-recovery.ts:restoreGatewayQueuedOperatorRecovery`                               | Moved to shared `admitStart` and now requires a fresh `operator.sessions.write` grant by default, with optional `agentId`; continuation delegate restore passes no `agentId`. Review permission and recipient binding for restart and retry.                                                                                                             |
| `src/plugins/runtime/generation-scope.ts:getPluginRuntimeGenerationRegistry`                              | Re-export removed from this module while definition remains in `generation-state.ts`. `plugin-generation-reload.test-support.ts` and `work-dispatch-authority.test-support.ts` import the removed re-export: a clean merge can leave these tests unable to compile.                                                                                      |
| `src/auto-reply/reply/session-event-handoff.ts:enqueueSessionEventForHost`                                | Session occurrence claiming, signal construction, and acceptance assertion moved into `prepareSessionEventOccurrence` before handoff; `continuation-wake.ts` calls this entry point. Check wake dedupe, cancellation, and restart settlement against the new claim timing.                                                                               |
| `src/auto-reply/reply/get-reply.ts:resolveReplyFromConfig`                                                | Event turns may inherit `internalEventExecution.producingRunModel`, and model profile resolution now precedes `resolveRunModelLevels(preparedModelProfile)`. `work-dispatch-execution.ts` invokes reply generation; check continuation wake model selection and no-model behavior.                                                                       |
| `src/agents/subagents/registry/subagent-registry-memory.ts:bindCompletionAuthority`                       | Requester completion no longer defaults from requester run, now asserts required custody and carries `producingRunModel`; `runWithCompletionAuthority` passes authority into callback. `work-dispatch-execution.ts` dynamically reads `subagentRuns`; inspect completion liveness, retained custody, and restart paths.                                  |
| `src/agents/subagents/registry/subagent-control-kill.ts:killSubagentRunAdmin`                             | Exact-running kill result and reason ownership changed. `session-reset-retention-resolve.ts` calls this cleanly merged owner; confirm reset/cancel notices target the same run.                                                                                                                                                                          |
| `src/agents/tools/gateway-caller-context.ts:composeReceiptAuthority`                                      | Receipt authority composition switched from repeated callback checks to captured session-source assertions; `work-dispatch.ts` and `delegate-dispatch-grant.ts` use caller identity isolation. Inspect authority retained across timer/restart boundaries.                                                                                               |
| `src/infra/agent-events.ts` lifecycle routing                                                             | Event delivery now uses the current lifecycle generation and plugin listeners rather than the old routing state. `continuation-dispatch-claims.ts` and `delegate-spawn-authority.ts` consume lifecycle checks; verify rotation and reset behavior.                                                                                                       |
| `src/config/sessions/session-entry-read-runtime.ts:readSessionEntryReadOnlyInWorker`                      | Environment capture and key selection changed. `continuation-wake.ts` and reset retention use it, so check physical session target after restart and env changes.                                                                                                                                                                                        |
| `src/shared/global-singleton.ts` reset phases                                                             | Singleton resets now settle in ordered phases; continuation custody/store modules use the singleton owner. Check shutdown and restart cleanup ordering against the retained maps.                                                                                                                                                                        |

These are semantic candidates, not proof of runtime failure. No executable tests were run: this scout did not resolve or build the merge. A resolver must apply Gate 2 feature-byte preservation, Gate 2.5 import-graph test walk, and Gate 2.7 upstream-content checks at each resolved candidate.

**Other cleanly merged, upstream-changed direct-import targets (still inspect in Gate 2.5):**

`src/agents/agent-scope.ts`, `src/agents/embedded-agent-runner/runs.ts`, `src/agents/prepared-model-runtime.types.ts`, `src/agents/subagents/registry/subagent-registry-read.ts`, `src/agents/subagents/registry/subagent-registry.types.ts`, `src/agents/subagents/registry/subagent-run-liveness.ts`, `src/agents/subagents/spawn/subagent-spawn-contract.ts`, `src/agents/tools/common.ts`, `src/auto-reply/get-reply-options.types.ts`, `src/auto-reply/reply/session-event-target.ts`, `src/config/io.runtime.ts`, `src/config/state-dir.ts`, `src/gateway/operator-invocation-authority.ts`, `src/gateway/server-plugin-runtime-client.ts`, `src/infra/delivery-queue-sqlite.kernel.ts`, `src/infra/diagnostic-events.ts`, `src/infra/fs-safe.ts`, `src/infra/kysely-sync.ts`, `src/infra/private-file-store.ts`, `src/infra/restart-recovery-errors.ts`, `src/infra/sqlite-worker-operation-admission.ts`, `src/logging/redact.ts`, `src/logging/subsystem.ts`, `src/plugins/registry-empty.ts`, `src/plugins/registry-types.ts`, `src/plugins/runtime.ts`, `src/process/command-queue.ts`, `src/process/gateway-work-admission.ts`, `src/sessions/session-controller.steer.ts`, `src/sessions/session-key-utils.ts`, `src/state/openclaw-state-db-cache.ts`, `src/state/openclaw-state-db-contract.ts`, `src/state/openclaw-state-db-readonly.ts`, `src/state/openclaw-state-db.ts`.

## Generated files and ratchets

| Conflicted artifact                                                                                                                                                                                                    | Owner command / disposition                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `packages/gateway-protocol/src/compiled/protocol.generated/predicates.js`                                                                                                                                              | `pnpm protocol:gen`; verify with `pnpm protocol:check` after source schema resolution. It has 2,729 textual markers.          |
| `src/state/postgres-schema.generated/` (8 conflicted files: `agent-port.json`, `agent-runtime.ts`, `portability-report.md`, both `sqlite-agent-catalogs` and `sqlite-state-catalogs` JSON/TS pairs, `state-port.json`) | `pnpm db:postgres:gen`; verify `pnpm db:postgres:check` after canonical SQLite/Postgres schema decisions.                     |
| `docs/reference/database-schemas/worker-access-inventory.md`                                                                                                                                                           | `pnpm db:worker-inventory:gen`; verify `pnpm db:worker-inventory:check`.                                                      |
| `docs/.generated/config-baseline.counts.json`, `docs/.generated/config-baseline.sha256`                                                                                                                                | `pnpm config:docs:gen`; counts is a ratchet budget and any increase needs deliberate review; verify `pnpm config:docs:check`. |
| `extensions/tsconfig.package-boundary.paths.json`, `extensions/xai/tsconfig.json`                                                                                                                                      | `pnpm plugin-sdk:sync-exports`; verify `pnpm plugin-sdk:check-exports`.                                                       |
| `config/test-mock-exports-baseline.txt`                                                                                                                                                                                | `pnpm check:test-mock-exports -- --prune` after verifying the current factory set; ratchet may only shrink.                   |

`package.json` conflicts and must be merged semantically before generators. `config/knip-dynamic-consumers.mjs` and `scripts/plugin-sdk-surface-report.mts` also conflict, but are maintained inputs/checker code, not generated outputs. No conflict in `pnpm-lock.yaml`, `scripts/lib/plugin-sdk-declaration-budget.mts`, or the test-lines allocation files. Run their checks after resolution; no budget bump is implied by this scout.

## Recommendation

**Stage the absorb.** First merge upstream at `d31aefeac1a121ecabce3f1304ad7efb039c7c80` (2026-11-29 23:58 UTC) into a new safe candidate, resolve and run the feature-byte, semantic, and upstream-content gates, then merge exact upstream `8695ff13fb513388bbd2c66b630fab11cbea1163` (or the freshly agreed target) and repeat affected gates. This splits a 7,139-commit, 149-path overlap around an upstream date boundary and lets the authority/model migrations be reviewed before the remaining drift. Staging does not waive the final exact-head proof and may not reduce total conflict count; it narrows each causal review window. No presentation ref should move during either stage.

## Every conflicted path

`F` = feature-linked three-way candidate, `M` = no direct feature marker / mechanical candidate, `G` = generator or ratchet. “Feature marker” is observed in the presentation-side diff, not inferred from path. Counts are unresolved `<<<<<<<` blocks; zero means modify/delete. Paths are grouped by area, with tests retained under the owning directory.

| Area                    | Path                                                                                  | Markers | Feature marker | Class |
| ----------------------- | ------------------------------------------------------------------------------------- | ------: | :------------: | :---: |
| `config`                | `config/knip-dynamic-consumers.mjs`                                                   |       1 |      yes       |   F   |
| `config`                | `config/test-mock-exports-baseline.txt`                                               |       1 |       no       |   G   |
| `docs`                  | `docs/.generated/config-baseline.counts.json`                                         |       1 |       no       |   G   |
| `docs`                  | `docs/.generated/config-baseline.sha256`                                              |       1 |       no       |   G   |
| `docs`                  | `docs/plugins/codex-harness-reference/restricted-turns.md`                            |       1 |      yes       |   F   |
| `docs`                  | `docs/reference/database-schemas/agent-schema-history.md`                             |       1 |      yes       |   F   |
| `docs`                  | `docs/reference/database-schemas/worker-access-inventory.md`                          |      53 |      yes       |   G   |
| `extensions/autoreview` | `extensions/autoreview/src/tool.ts`                                                   |       1 |       no       |   M   |
| `extensions/codex`      | `extensions/codex/native-tool-policy.ts`                                              |       1 |      yes       |   F   |
| `extensions/codex`      | `extensions/codex/src/app-server/dynamic-tool-build.ts`                               |       1 |      yes       |   F   |
| `extensions/codex`      | `extensions/codex/src/app-server/side-question.ts`                                    |       2 |      yes       |   F   |
| `extensions/config`     | `extensions/tsconfig.package-boundary.paths.json`                                     |       1 |      yes       |   G   |
| `extensions/xai`        | `extensions/xai/tsconfig.json`                                                        |       1 |      yes       |   G   |
| `packages`              | `packages/gateway-protocol/src/compiled/protocol.generated/predicates.js`             |    2729 |      yes       |   G   |
| `root`                  | `package.json`                                                                        |       2 |      yes       |   F   |
| `scripts`               | `scripts/perf/subagent-sweep-measure.ts`                                              |       1 |       no       |   M   |
| `scripts`               | `scripts/plugin-sdk-surface-report.mts`                                               |       2 |      yes       |   F   |
| `src/agents`            | `src/agents/agent-create.retained-schema.test.ts`                                     |       2 |      yes       |   F   |
| `src/agents`            | `src/agents/agent-tools.assembly.ts`                                                  |       1 |      yes       |   F   |
| `src/agents`            | `src/agents/agent-tools.before-tool-call.wrapper.ts`                                  |       1 |       no       |   M   |
| `src/agents`            | `src/agents/command/attempt-execution.helpers.ts`                                     |       1 |       no       |   M   |
| `src/agents`            | `src/agents/command/attempt-execution.ts`                                             |       1 |      yes       |   F   |
| `src/agents`            | `src/agents/embedded-agent-runner/cli-backend-dispatch-transcript.ts`                 |       1 |       no       |   M   |
| `src/agents`            | `src/agents/embedded-agent-runner/compact-reasons.ts`                                 |       2 |       no       |   M   |
| `src/agents`            | `src/agents/embedded-agent-runner/compact.types.ts`                                   |       1 |       no       |   M   |
| `src/agents`            | `src/agents/embedded-agent-runner/run.timeout-triggered-compaction.test-support.ts`   |       0 |      yes       |   F   |
| `src/agents`            | `src/agents/embedded-agent-runner/run/attempt-prompt-submit.ts`                       |       1 |      yes       |   F   |
| `src/agents`            | `src/agents/embedded-agent-runner/run/overflow-context-recovery.ts`                   |       2 |       no       |   M   |
| `src/agents`            | `src/agents/embedded-agent-runner/run/payloads.ts`                                    |       1 |      yes       |   F   |
| `src/agents`            | `src/agents/embedded-agent-runner/run/timeout-context-recovery.ts`                    |       0 |       no       |   M   |
| `src/agents`            | `src/agents/embedded-agent-runner/server-endpoint-compaction.test.ts`                 |       0 |       no       |   M   |
| `src/agents`            | `src/agents/embedded-agent-runner/server-endpoint-compaction.ts`                      |       0 |       no       |   M   |
| `src/agents`            | `src/agents/embedded-agent-runner/types.ts`                                           |       1 |       no       |   M   |
| `src/agents`            | `src/agents/embedded-agent-utils.ts`                                                  |       1 |      yes       |   F   |
| `src/agents`            | `src/agents/openclaw-tools.ts`                                                        |       2 |      yes       |   F   |
| `src/agents`            | `src/agents/session-transcript-repair.ts`                                             |       1 |      yes       |   F   |
| `src/agents`            | `src/agents/subagents/announce/subagent-announce-direct-delivery.ts`                  |       1 |      yes       |   F   |
| `src/agents`            | `src/agents/subagents/announce/subagent-announce-dispatch.ts`                         |       1 |      yes       |   F   |
| `src/agents`            | `src/agents/subagents/announce/subagent-announce-result.ts`                           |       4 |      yes       |   F   |
| `src/agents`            | `src/agents/subagents/announce/subagent-announce.ts`                                  |       9 |      yes       |   F   |
| `src/agents`            | `src/agents/subagents/registry/subagent-active-context.ts`                            |       1 |      yes       |   F   |
| `src/agents`            | `src/agents/subagents/registry/subagent-announcement.worker.test.ts`                  |       1 |       no       |   M   |
| `src/agents`            | `src/agents/subagents/registry/subagent-delivery-state.ts`                            |       1 |      yes       |   F   |
| `src/agents`            | `src/agents/subagents/registry/subagent-registry-lifecycle-announce-cleanup.ts`       |       1 |      yes       |   F   |
| `src/agents`            | `src/agents/subagents/registry/subagent-registry-lifecycle-bookkeeping.ts`            |       2 |      yes       |   F   |
| `src/agents`            | `src/agents/subagents/registry/subagent-registry-run-launch.ts`                       |       1 |       no       |   M   |
| `src/agents`            | `src/agents/subagents/registry/subagent-registry-suspended-delivery.ts`               |       0 |      yes       |   F   |
| `src/agents`            | `src/agents/subagents/registry/subagent-registry-sweeper.test-support.ts`             |       2 |       no       |   M   |
| `src/agents`            | `src/agents/subagents/registry/subagent-registry-sweeper.ts`                          |       6 |      yes       |   F   |
| `src/agents`            | `src/agents/subagents/registry/subagent-registry-work-index.ts`                       |       1 |      yes       |   F   |
| `src/agents`            | `src/agents/subagents/registry/subagent-registry.persistence-fixture.test-support.ts` |       1 |       no       |   M   |
| `src/agents`            | `src/agents/subagents/registry/subagent-registry.ts`                                  |       3 |      yes       |   F   |
| `src/agents`            | `src/agents/subagents/registry/subagent-registry.typing.test.ts`                      |       3 |       no       |   M   |
| `src/agents`            | `src/agents/subagents/spawn/subagent-attachments.ts`                                  |       1 |      yes       |   F   |
| `src/agents`            | `src/agents/subagents/spawn/subagent-spawn-request.ts`                                |       1 |      yes       |   F   |
| `src/agents`            | `src/agents/subagents/spawn/subagent-spawn.ts`                                        |       7 |      yes       |   F   |
| `src/agents`            | `src/agents/system-prompt.ts`                                                         |       3 |      yes       |   F   |
| `src/agents`            | `src/agents/tool-call-shared.ts`                                                      |       2 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/agent-runner-embedded-candidate.ts`                             |       3 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/agent-runner-error-handler.ts`                                  |       1 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/agent-runner-execute.ts`                                        |       1 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/agent-runner-execution-outcome.ts`                              |       1 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/agent-runner-execution-results.test.ts`                         |       1 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/agent-runner-execution.types.ts`                                |       1 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/agent-runner-fallback-candidate.ts`                             |       1 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/agent-runner-fallback-cycle.types.ts`                           |       1 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/agent-runner-memory.ts`                                         |       3 |       no       |   M   |
| `src/auto-reply`        | `src/auto-reply/reply/agent-runner-result-accounting.ts`                              |       2 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/agent-runner-result-payloads.ts`                                |       1 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/agent-runner-result.ts`                                         |       3 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/agent-runner-run.ts`                                            |       1 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/followup-runner.test.ts`                                        |       2 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/get-reply-run-execute.ts`                                       |       2 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/normalize-reply.ts`                                             |       1 |       no       |   M   |
| `src/auto-reply`        | `src/auto-reply/reply/reply-agent-turn-preparation.ts`                                |       1 |       no       |   M   |
| `src/auto-reply`        | `src/auto-reply/reply/session-event-context.ts`                                       |       2 |       no       |   M   |
| `src/auto-reply`        | `src/auto-reply/reply/session-event-contract.ts`                                      |       1 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/session-reset-cleanup.ts`                                       |       1 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/session-system-events.ts`                                       |       1 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/session.test.ts`                                                |       1 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/session.ts`                                                     |       2 |      yes       |   F   |
| `src/auto-reply`        | `src/auto-reply/reply/source-reply-delivery-mode.ts`                                  |       1 |       no       |   M   |
| `src/auto-reply`        | `src/auto-reply/reply/streaming-directives.ts`                                        |       1 |      yes       |   F   |
| `src/cli`               | `src/cli/update-cli-assertions.test-support.ts`                                       |       2 |       no       |   M   |
| `src/cli`               | `src/cli/update-cli.already-current.test.ts`                                          |       0 |       no       |   M   |
| `src/cli`               | `src/cli/update-cli.candidate-activation.test.ts`                                     |       0 |       no       |   M   |
| `src/cli`               | `src/cli/update-cli.fresh-doctor.test.ts`                                             |       4 |       no       |   M   |
| `src/cli`               | `src/cli/update-cli.node-runtime.test.ts`                                             |       2 |       no       |   M   |
| `src/cli`               | `src/cli/update-cli.package-lifecycle.test.ts`                                        |       2 |       no       |   M   |
| `src/cli`               | `src/cli/update-cli.post-core-handoff.test.ts`                                        |       1 |       no       |   M   |
| `src/cli`               | `src/cli/update-cli.preactivation-inspection.test.ts`                                 |       0 |       no       |   M   |
| `src/cli`               | `src/cli/update-cli.service-authority.test.ts`                                        |       1 |       no       |   M   |
| `src/cli`               | `src/cli/update-cli.target-schema.test.ts`                                            |       2 |       no       |   M   |
| `src/cli`               | `src/cli/update-cli.test.ts`                                                          |       1 |       no       |   M   |
| `src/cli`               | `src/cli/update-cli.windows-lifecycle.test.ts`                                        |       2 |       no       |   M   |
| `src/cli`               | `src/cli/update-cli/update-command-candidate-admission.test-support.ts`               |       1 |       no       |   M   |
| `src/cli`               | `src/cli/update-cli/update-command-definition-recovery.test-support.ts`               |       1 |       no       |   M   |
| `src/cli`               | `src/cli/update-cli/update-command-service-command.ts`                                |       1 |       no       |   M   |
| `src/commands`          | `src/commands/doctor-session-canonical-keys.completions.test.ts`                      |       4 |      yes       |   F   |
| `src/config`            | `src/config/sessions/session-entry-projection.ts`                                     |       1 |       no       |   M   |
| `src/config`            | `src/config/sessions/session-run-lifecycle-projection.ts`                             |       1 |      yes       |   F   |
| `src/config`            | `src/config/sessions/session-sharing-store.async.ts`                                  |       1 |       no       |   M   |
| `src/config`            | `src/config/sessions/session-sharing-store.native.ts`                                 |       1 |       no       |   M   |
| `src/config`            | `src/config/sessions/session-sharing-store.worker.ts`                                 |       1 |      yes       |   F   |
| `src/config`            | `src/config/sessions/store-maintenance-preserve.ts`                                   |       4 |       no       |   M   |
| `src/config`            | `src/config/sessions/types.ts`                                                        |       1 |      yes       |   F   |
| `src/daemon`            | `src/daemon/program-args.ts`                                                          |       1 |       no       |   M   |
| `src/gateway`           | `src/gateway/server-methods/chat-pending-inputs.test.ts`                              |       3 |      yes       |   F   |
| `src/gateway`           | `src/gateway/server-methods/sessions-compact.ts`                                      |       1 |      yes       |   F   |
| `src/gateway`           | `src/gateway/session-lifecycle-state.test.ts`                                         |       1 |      yes       |   F   |
| `src/gateway`           | `src/gateway/session-reset-service.ts`                                                |       1 |      yes       |   F   |
| `src/infra`             | `src/infra/database-engine/agent-port-descriptor.ts`                                  |       4 |      yes       |   F   |
| `src/infra`             | `src/infra/database-engine/state-port.postgres.test.ts`                               |       1 |      yes       |   F   |
| `src/infra`             | `src/infra/delivery-queue-sqlite-bound.ts`                                            |       1 |       no       |   M   |
| `src/infra`             | `src/infra/diagnostic-trace-context.ts`                                               |       1 |       no       |   M   |
| `src/infra`             | `src/infra/lifecycle-timer-retention.test-support.ts`                                 |       1 |       no       |   M   |
| `src/infra`             | `src/infra/runtime-worker-url.test.ts`                                                |       2 |       no       |   M   |
| `src/infra`             | `src/infra/runtime-worker-url.ts`                                                     |       1 |       no       |   M   |
| `src/infra`             | `src/infra/system-events.capacity.test.ts`                                            |       1 |       no       |   M   |
| `src/infra`             | `src/infra/system-events.ts`                                                          |       1 |      yes       |   F   |
| `src/infra`             | `src/infra/update-managed-service-handoff-boundary.test-support.ts`                   |       1 |       no       |   M   |
| `src/infra`             | `src/infra/worker-cpu.ts`                                                             |       2 |       no       |   M   |
| `src/sessions`          | `src/sessions/user-turn-transcript.ts`                                                |       1 |      yes       |   F   |
| `src/state`             | `src/state/openclaw-agent-cold-navigation-migration.test.ts`                          |       1 |      yes       |   F   |
| `src/state`             | `src/state/openclaw-agent-db-engine.postgres.test.ts`                                 |       2 |      yes       |   F   |
| `src/state`             | `src/state/openclaw-agent-db-engine.ts`                                               |       2 |      yes       |   F   |
| `src/state`             | `src/state/openclaw-agent-db-schema.ts`                                               |       2 |      yes       |   F   |
| `src/state`             | `src/state/openclaw-agent-db-session-migrations.ts`                                   |       1 |      yes       |   F   |
| `src/state`             | `src/state/openclaw-agent-pending-inputs-schema.test.ts`                              |       7 |      yes       |   F   |
| `src/state`             | `src/state/openclaw-agent-schema-history.ts`                                          |       1 |      yes       |   F   |
| `src/state`             | `src/state/openclaw-migration-witness.schema.ts`                                      |       1 |      yes       |   F   |
| `src/state`             | `src/state/openclaw-schema-versions.ts`                                               |       2 |      yes       |   F   |
| `src/state`             | `src/state/postgres-schema.generated/agent-port.json`                                 |       7 |       no       |   G   |
| `src/state`             | `src/state/postgres-schema.generated/agent-runtime.ts`                                |       1 |       no       |   G   |
| `src/state`             | `src/state/postgres-schema.generated/portability-report.md`                           |       2 |       no       |   G   |
| `src/state`             | `src/state/postgres-schema.generated/sqlite-agent-catalogs.json`                      |       1 |       no       |   G   |
| `src/state`             | `src/state/postgres-schema.generated/sqlite-agent-catalogs.ts`                        |      23 |       no       |   G   |
| `src/state`             | `src/state/postgres-schema.generated/sqlite-state-catalogs.json`                      |       1 |      yes       |   G   |
| `src/state`             | `src/state/postgres-schema.generated/sqlite-state-catalogs.ts`                        |      62 |      yes       |   G   |
| `src/state`             | `src/state/postgres-schema.generated/state-port.json`                                 |      46 |      yes       |   G   |
| `src/state`             | `src/state/schema-migration-backup-tables.ts`                                         |       1 |      yes       |   F   |
| `src/state`             | `src/state/sqlite-query-plan.test.ts`                                                 |       1 |       no       |   M   |
| `src/status`            | `src/status/status-message.ts`                                                        |       1 |      yes       |   F   |
| `test`                  | `test/scripts/ci-node-test-plan.test.ts`                                              |       0 |      yes       |   F   |
| `test`                  | `test/scripts/ui.test.ts`                                                             |       2 |       no       |   M   |
| `test`                  | `test/vitest-projects-config.test.ts`                                                 |       1 |       no       |   M   |
| `test`                  | `test/vitest/vitest.database-worker-core-paths.mjs`                                   |       1 |      yes       |   F   |
| `test`                  | `test/vitest/vitest.gateway-server-paths.mjs`                                         |       2 |      yes       |   F   |
| `test`                  | `test/vitest/vitest.unit-fast-paths.mjs`                                              |       1 |      yes       |   F   |
