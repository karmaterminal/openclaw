# R-CD-3 closed-scope compaction causal proof

## Ref contract

| Category | Named ref | Full SHA / identity | Evidence |
| --- | --- | --- | --- |
| Product/base | `karmaterminal/openclaw:gloss/20261209/j14-upstream-merge` (P) | `a5866bd24865a556b2e38768fa39826189b1ae87` | The local commit object, origin tracking ref, and server ref match. No local branch with this name exists. P remains unchanged. |
| Safe lane | `codeagent/rcd3-closed-scope-compaction` | Code head `f12a1b67baa8f8a0b05191ef2bac871b12b9f7b3`; evidence-only closeout commit follows | Local, origin tracking, and server matched at the code head. The unchanged P branch was published before lane evidence. |
| CI/workflow | N/A | N/A | No workflow dispatched; acceptance is focused-only. |
| Presentation | `openclaw/openclaw#129388`, head `karmaterminal/openclaw:codeagent/85651-upstream-1ba243c8-gates` | `c5dd93ddf9735d5017049edad3fb3e2c811b043e` | Local object, origin tracking, origin server, and read-only `gh pr view` match; untouched. |
| Docs/proofs | Elliott `R-CD-3`, `20261210T023659Z-r-cd-3-23bbb03f` | N/A (sealed live run ID, not a Git ref) | Read-only observation from the workorder; no row refire or corpus edit. This file and local proof logs are lane artifacts. |

## Finding and cut

The reported journal's enqueue at 18:37:34.747 and resolved failure 151 ms later are consistent with a queued compaction retaining the requesting turn's async context. The exact local negative control below reproduces `ok=false`, `compacted=false`, and `reason="Async work scope is closed"`. It does not independently reproduce the live journal or prove that all production prerequisites held in that run.

The owning boundary is `createRequestCompactionTool`: the tool promises to run after the turn and starts `triggerCompaction` before returning its acknowledgment (`src/agents/tools/request-compaction-tool.ts:379`). The embedded runner opens a turn `AsyncWorkScope`, runs the candidate in it, then drains it after the candidate settles (`src/agents/embedded-agent-runner/run-orchestrator.ts:322`, `:604`, `:611`). Both live continuation constructors supply a queued compaction closure (`src/auto-reply/reply/agent-runner-embedded-candidate.ts:244`, `:250`; `src/agents/command/attempt-execution.continuation.ts:90`, `:94`). The queued owner waits for the session lane (`src/agents/embedded-agent-runner/compact.queued.ts:113`, `:171`; `src/agents/embedded-agent-runner/compact.foreground-work.ts:79`). Its context-engine path reaches `compactContextEngineWithSafetyTimeout` (`src/agents/embedded-agent-runner/compact.queued-execution.ts:341`), which calls `trackAsyncWork` (`src/agents/embedded-agent-runner/compaction-safety-timeout.ts:65`, `:94`). `AsyncWorkScope.track` rejects after close (`src/shared/async-work-scope.ts:95`, `:161`), and the queued runner maps that rejection to `{ok:false, compacted:false, reason}` (`src/agents/embedded-agent-runner/compact.queued-execution.ts:365`, `:372`). The tool then logs the resolved failure and notifies the session (`src/agents/tools/request-compaction-tool.ts:417`). The classifier has no closed-scope code, so this reason classifies as `unknown` (`src/agents/embedded-agent-runner/compact-reasons.ts:145`).

The production cut is two changed lines: import `runInDetachedAsyncContext`, then start the existing trigger with `runInDetachedAsyncContext(() => opts.triggerCompaction(request))`. The guard, pending set, success and failure handlers, trace fields, and queued runner remain intact. `git diff a5866bd2 f12a1b67 --stat` reports two files, 55 insertions and 2 deletions (53 test lines, 2 production insertions, 2 production deletions). The production patch is:

```diff
@@
 import { createSubsystemLogger } from "../../logging/subsystem.js";
+import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
@@
-        void opts
-          .triggerCompaction(request)
+        void runInDetachedAsyncContext(() => opts.triggerCompaction(request))
           .then(
```

The full review diff is `git diff a5866bd24865a556b2e38768fa39826189b1ae87 f12a1b67baa8f8a0b05191ef2bac871b12b9f7b3 -- src/agents/tools/request-compaction-tool.ts src/agents/tools/request-compaction-tool.closed-scope.test.ts`.

## Other continuation paths

| Path | Closed-turn-scope assessment |
| --- | --- |
| `continue_work` | The tool records a request (`src/agents/tools/continue-work-tool.ts:89`); turn completion persists and schedules the batch (`src/auto-reply/reply/agent-runner-continuation-signal.ts:288`, `:468`). Its timer re-enters Gateway admission and current plugin generation (`src/auto-reply/continuation/work-dispatch.ts:98`, `:183`). This is a different dispatch path; no request-compaction safety call occurs. The follow-up admission sibling passed 8 tests. The timer's independent-root admission can still inherit an async frame until the new turn is admitted, so this result is scoped to the tested flow. |
| `continue_delegate` | The tool awaits durable enqueue (`src/agents/tools/continue-delegate-tool.ts:441`), and the reply completion awaits dispatch (`src/auto-reply/reply/agent-runner-continuation-schedule.ts:54`). Its delayed hedge explicitly starts detached Gateway work (`src/auto-reply/continuation/delegate-dispatch-hedge.ts:164`, `:177`). The closed-arming-scope hedge sibling passed 3 tests. |
| Delegate return | Return delivery records call `requestContinuationWake` (`src/auto-reply/continuation/targeting.ts:396`). Its timer hands off to `enqueueSessionEventForHost` (`src/auto-reply/continuation/continuation-wake.ts:106`, `:187`), whose background continuation enters detached Gateway work (`src/auto-reply/reply/session-event-handoff.ts:784`). The wake/replay sibling passed 19 tests. |

These paths are not shown to hit the specific `compactWithSafetyTimeout` closed-scope refusal. The sibling tests are checks of their existing composition, not a fleet-wide absence proof.

## Exact experiment and validation

All focused runs used `timeout 180s oc-focused --worktree "$PWD" --link-deps-from /home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-cand8-gnx-6fdb5df7 <test-file>`. P's and the supplied dependency tree's `pnpm-lock.yaml` hashes both equal `8de8b6b7026db4d51746eabc0ac004d6253c5f8b0cfb1eece4120e8ec5c1bb25`. An initial baseline attempt was RUN-BROKEN before Vitest due to this worktree's old dependency link; it was replaced with the supplied lock-matched tree. The valid P baseline [existing-p.log.gz](proof/rcd3/existing-p.log.gz) passed 25 tests even while the incident boundary was broken. The archived logs preserve exact stdout/stderr bytes; read them with `gzip -dc <path>`.

| Phase | Head / command | Exact log | Key receipt |
| --- | --- | --- | --- |
| RED | P source plus the test-only change later committed as `f78631709080c98badeee6d3a5860b4482d8c04b` | [red-p.log.gz](proof/rcd3/red-p.log.gz) | `VERDICT RED`; received `ok=false`, `compacted=false`, `reason="Async work scope is closed"`. |
| GREEN | Production fix at `f12a1b67baa8f8a0b05191ef2bac871b12b9f7b3` | [green.log.gz](proof/rcd3/green.log.gz) | `VERDICT PASS`, 1/1. |
| Patch-only revert RED | `oc-focused --revert-proof a5866bd2 --worktree "$PWD" --link-deps-from /home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-cand8-gnx-6fdb5df7 src/agents/tools/request-compaction-tool.closed-scope.test.ts` | [revert-red.log.gz](proof/rcd3/revert-red.log.gz), [raw failure](proof/rcd3/revert-red-raw.log.gz) | `VERDICT PROVEN`; only the production tool file reverted, then restored; RED again reported the same reason. |
| Reapplied GREEN | Same focused test at restored code head | [reapply-green.log.gz](proof/rcd3/reapply-green.log.gz) | `VERDICT PASS`, 1/1. |

Sibling `oc-focused` results at the code head, each as a separate one-worker run with the command prefix above: `src/agents/tools/request-compaction-tool.test.ts` 37/37; `src/agents/tools/request-compaction-tool.volitional-threading.test.ts` 25/25; `src/agents/tools/request-compaction-tool.classifier-emission.test.ts` 4/4; `src/agents/tools/request-compaction-tool.callsite-threading.test.ts` 17/17; `src/auto-reply/reply/agent-runner.continuation-postcompaction-autocompaction.test.ts` 5/5; `src/auto-reply/continuation/delegate-dispatch-hedge.work-scope.test.ts` 3/3; `src/auto-reply/continuation/work-dispatch.followup-admission.test.ts` 8/8; `src/auto-reply/continuation/continuation-wake.test.ts` 19/19. `node_modules/.bin/oxfmt --check src/agents/tools/request-compaction-tool.ts src/agents/tools/request-compaction-tool.closed-scope.test.ts` passed; `node scripts/run-oxlint.mjs --tsconfig test/tsconfig/tsconfig.core.test.agents-tools.json src/agents/tools/request-compaction-tool.ts src/agents/tools/request-compaction-tool.closed-scope.test.ts` passed; `node scripts/run-tsgo.mjs -p test/tsconfig/tsconfig.core.test.agents-tools.json --incremental` passed; `git diff --check` passed.

The historical upstream main absorbed by P is `6c01bd124dbbcd540901255a1d4a3dcd69f8204b` (second parent of merge `c70c6319222c3b2d675b339febba7f44983dded8`). It contains the tracked compaction helper but not `request-compaction-tool.ts`, so the exact regression cannot run there. The fork presentation base `c5dd93ddf9735d5017049edad3fb3e2c811b043e` contains both the undetached tool call and the tracked helper; this is source-level fork-base classification, not a behavioral run on that base. The installed prebuilt GitNexus fork was `/home/figs/src/gitnexus/gitnexus` at `3c1e686edfc1acaac882927cada121ddd7c47bcc`, CLI `1.6.5`; `gitnexus status` reported this worktree unindexed, so the source-trace fallback was used and no GitNexus graph claim is made.

No Mode-B, Gate 3g, workflow, deploy, SSH, PR, live Gateway change, cand8 change, or sealed corpus edit was made. Live incident causality remains bounded by the read-only journal observation and this patch-coupled local experiment.
