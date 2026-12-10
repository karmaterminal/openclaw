# R-CD-3 trace-parent lane

## Named refs before evidence

| Category | Ref | Full SHA | Local/tracking/server equality |
| --- | --- | --- | --- |
| Product/base | `origin/gloss/20261209/j14-upstream-merge` (P) | `a5866bd24865a556b2e38768fa39826189b1ae87` | Local object, tracking ref, and `git ls-remote origin` matched. |
| Safe lane | `codeagent/rcd3-trace-parent` | Reviewed code head `f40dedae9172044425886ebb1a01eaefa991eb33` | Local `HEAD`, tracking ref, and `git ls-remote origin` matched before this report-only closeout commit. The unchanged lane was published at `8a1f2d1ef8b8c5bbfdc06ff8e20f1da493f03569` before lane evidence. |
| CI/workflow | N/A | N/A | No CI dispatch authorized. |
| Presentation | N/A | N/A | Untouched. |
| Docs/proof | N/A | N/A | No separate ref; this report belongs to the safe lane. |

The lane starts from `codeagent/rcd3-closed-scope-compaction` at `8a1f2d1ef8b8c5bbfdc06ff8e20f1da493f03569`. Its local, tracking, and server refs matched before testing. There was no Mode-B, other dispatch, deploy, SSH, PR, cand8 change, or corpus edit.

## Source map and invariant

| Boundary | Source |
| --- | --- |
| Carrier creation | `src/agents/tools/request-compaction-tool.ts:327-328` formats the active span; `:354-365` puts it in `request.traceparent`. |
| Detachment and trigger | `src/agents/tools/request-compaction-tool.ts:379` starts `triggerCompaction(request)` in a detached async context. |
| Live trigger forwarding | `src/auto-reply/reply/agent-runner-embedded-candidate.ts:244-267` and `src/agents/command/attempt-execution.continuation.ts:90-114` forward the explicit carrier to queued compaction. |
| Direct owner and selection | `src/agents/embedded-agent-runner/direct-compaction.ts:22-51,70-73` owns the attempt; `direct-compaction-preparation.ts:121-123` selects `getActiveDiagnosticTraceContext() ?? createDiagnosticTraceContext()`. `compaction-session-agent.ts:239` passes that selected trace to the model-call diagnostic wrapper. |
| Trace API | `src/infra/diagnostic-trace-context.ts:106` parses W3C traceparent; `:165-171` rebuilds its trace and span; `:253-272` runs with only the diagnostic trace context and calls through unchanged for absent/invalid carriers. |
| Separate release span | `src/auto-reply/reply/agent-runner-embedded-candidate.ts:279-286` and `src/agents/command/attempt-execution.continuation.ts:178-185` forward the carrier independently to release; `src/infra/continuation-tracer.ts:1074-1076` consumes it for `continuation.compaction.released`. |

The invariant is that a detached compaction's model-call diagnostics inherit the requesting span's trace ID and span ID from the explicit carrier. The direct compaction owner now runs its attempt with `runWithDiagnosticTraceparent(params.traceparent, ...)`. The tool's detachment and its closed-work-scope fix remain unchanged; no caller ALS snapshot is restored. With no valid carrier, the API calls through without changing the prior behavior. This trace-only repair changes no persisted state, rollback path, or restart recovery contract. Existing direct-compaction cancellation, cleanup, and auth-preparation paths still run through the same work owner.

## Causal proof

All focused runs used `timeout 180s oc-focused --worktree /home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-rcd3-trace-parent --link-deps-from /home/figs/flesh_beast_best_beast/source/WORKTREES/openclaw-cand8-gnx-6fdb5df7 <test-file>`, except the same-host rejected-head sibling checkout noted below. The lock hash matched the donor: `8de8b6b7026db4d51746eabc0ac004d6253c5f8b0cfb1eece4120e8ec5c1bb25`. Each linked log is the raw Vitest output compressed with `gzip -n`; the `oc-focused` receipts are recorded here.

| Phase | Source/test head | Log | Receipt |
| --- | --- | --- | --- |
| RED 2, test-only commit | `b2a9ae94ebb0dac1375083a1ff2541e37eb54972` (source still `8a1f2d1e`) | [red2.log.gz](proof/rcd3-trace-parent/red2.log.gz) | `VERDICT RED`, 1/1 failed as the diagnostic wrapper received a fresh root with trace flags `01` instead of request trace `0af7651916cd43dd8448eb211c80319c`, span `b7ad6b7169203331`, flags `00`. |
| GREEN | `f40dedae9172044425886ebb1a01eaefa991eb33` | [green.log.gz](proof/rcd3-trace-parent/green.log.gz) | `VERDICT PASS`, 1/1. The test also asserts the trigger received the explicit carrier. |
| Patch-only revert | `oc-focused --revert-proof 8a1f2d1ef8b8c5bbfdc06ff8e20f1da493f03569 ... compact.traceparent.test.ts` on `f40dedae` | [revert-green.log.gz](proof/rcd3-trace-parent/revert-green.log.gz), [revert-red.log.gz](proof/rcd3-trace-parent/revert-red.log.gz) | `VERDICT PROVEN`: GREEN 1/1, then RED 1/1 when only `direct-compaction.ts` was reverted, then restored. Reverted RED again showed a new trace ID/span and flags `01`. |
| Reapplied GREEN | Restored `f40dedae9172044425886ebb1a01eaefa991eb33` | [reapply-green.log.gz](proof/rcd3-trace-parent/reapply-green.log.gz) | `VERDICT PASS`, 1/1. |
| Prior closed-scope regression under rejected source | Detached test-only `b2a9ae94ebb0dac1375083a1ff2541e37eb54972` | [closed-scope-rejected.log.gz](proof/rcd3-trace-parent/closed-scope-rejected.log.gz) | `VERDICT PASS`, 1/1; the first closed-scope test was not edited. It also passed 1/1 at fixed `2a99776b49c3f7cdad77d95d6c13928260594428`. |

The test enters through `createRequestCompactionTool`, uses its real detachment, executes direct compaction with the existing fixture, and captures the actual trace argument to `wrapStreamFnWithDiagnosticModelCallEvents`. The fixture uses a synthetic model; this proves the composition and selected diagnostic trace, not an external provider call or live Gateway turn.

## Siblings and static checks

- `request-compaction-tool.test.ts`, `.callsite-threading.test.ts`, `.volitional-threading.test.ts`, and `.classifier-emission.test.ts`: 83/83, one `agents-tools` run at `2a99776b49c3f7cdad77d95d6c13928260594428`.
- `src/infra/diagnostic-trace-context.test.ts`: 10/10 at `2a99776b49c3f7cdad77d95d6c13928260594428`.
- `src/agents/embedded-agent-runner/compact.auth-preparation.test.ts`: 10/10 at `2a99776b49c3f7cdad77d95d6c13928260594428`, including direct cancellation and fallback/auth paths.
- `node_modules/.bin/oxfmt --check src/agents/embedded-agent-runner/direct-compaction.ts src/agents/embedded-agent-runner/compact.traceparent.test.ts`: pass. `git diff --check`: pass.
- `node scripts/run-oxlint.mjs --tsconfig test/tsconfig/tsconfig.core.test.agents-embedded.json src/agents/embedded-agent-runner/direct-compaction.ts src/agents/embedded-agent-runner/compact.traceparent.test.ts` and `node scripts/run-tsgo.mjs -p test/tsconfig/tsconfig.core.test.agents-embedded.json --incremental`: pass at `f40dedae` in an isolated same-host exact-lock checkout with physical hardlinked dependencies. The linked lane worktree's static wrappers reject external declaration paths before checking code; that is a tooling constraint, not a code verdict. The isolated checkout was removed after the checks.

Review the entire source delta in [review-src.diff](proof/rcd3-trace-parent/review-src.diff), generated by `git diff a5866bd24865a556b2e38768fa39826189b1ae87 HEAD -- src`. It contains the first closed-scope repair and regression plus this trace-parent repair and regression. Acceptance path: focused-only; no Mode-B or Gate 3g run was authorized.
