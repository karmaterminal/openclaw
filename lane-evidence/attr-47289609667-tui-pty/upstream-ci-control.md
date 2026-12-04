# What upstream's own CI says about these six tests

Short answer: **upstream CI never runs the six red tests in any tier we could find.** The `core-runtime-tui-pty`
shard (`test/vitest/vitest.tui-pty.config.ts`, 12 files, 99 tests) is a dist-dependent runtime-integration
shard that upstream's planner keeps out of its automatic tiers; the fork's Mode-B runs it because Mode-B plans
with `includeReleaseOnlyRuntimeTests: true` (compact-plan.mjs deviation table, bootstrap 844e500c). What upstream
does run, in every tier, is one hand-picked case of `tui-pty-local.e2e.test.ts` through the built CLI, inside the
`build-artifacts` job (`.github/workflows/ci.yml`, `RUN_TUI_PTY` block; the ci.yml blob is byte-identical at
`16d33a13` and `7e596ee0`):

```
NODE_OPTIONS=--max-old-space-size=8192 OPENCLAW_TUI_PTY_INCLUDE_LOCAL=1 OPENCLAW_TUI_PTY_USE_BUILT_CLI=1 OPENCLAW_VITEST_MAX_WORKERS=2 \
  node scripts/run-vitest.mjs run --config test/vitest/vitest.tui-pty.config.ts src/tui/tui-pty-local.e2e.test.ts \
  --testNamePattern "launches openclaw chat as local mode through a real PTY"
```

That case also runs `/exit` → `waitForExit()` with the same 4 s `LOCAL_EXIT_TIMEOUT_MS`, so it is a weak but real
upstream control of the exit path; it never exercises the local-shell, auth-child, console-eval or Ctrl+D paths
that timed out in Mode-B.

## Receipts (all from `gh api .../actions/jobs/<id>/logs`; files in `history/`)

| upstream run             | tier                                                              | head                                                                                                                                     | test files vs `7e596ee0`                                  | tui-pty coverage                                                                                                                                                                                                        | result                                                          |
| ------------------------ | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 46362771364              | push CI for `7e596ee0` itself                                     | `7e596ee0`                                                                                                                               | —                                                         | —                                                                                                                                                                                                                       | **cancelled** (superseded); no node shard in its 242 check-runs |
| 46362995219              | push CI for direct child `fcf00151`                               | `fcf00151`                                                                                                                               | identical                                                 | none (push CI skips node shards: 40 skipped / 1 success)                                                                                                                                                                | —                                                               |
| 46359948614, 46368886561 | hourly scheduled main validation (168 jobs, 75 node bundles each) | `07b586a7` (9 commits before), `ba10ce4b` (21 after)                                                                                     | all seven TUI PTY test/support/config files identical     | **none**: no job log contains `core-runtime-tui-pty` or `vitest.tui-pty.config` (84 node job logs scanned for 46359948614)                                                                                              | run-level failure elsewhere                                     |
| 45952476173              | PR #200605 (the PR that last changed `tui-pty-local.e2e.test.ts`) | `d2e80ad2`                                                                                                                               | e2e file identical; `tui-pty-local-test-support.ts` older | `build-artifacts` ran the single case: `✓ launches openclaw chat as local mode through a real PTY 10312ms`, 1 passed / 12 skipped; the 23 `checks-node-changed*` bundles ran only `src/tui/*.test.ts` unit files on Bun | success                                                         |
| 46178324045              | PR #200185 (last change to `tui-pty-local-test-support.ts`)       | `66f0126c`                                                                                                                               | all seven files identical                                 | `build-artifacts`: `✓ … 8217ms`, 1 passed / 12 skipped; 38 changed bundles: no e2e                                                                                                                                      | run failure elsewhere                                           |
| 46690387687              | **full-release-validation** (283 jobs, 94 node bundles)           | `f18e1665` (release-ci branch, 12-01; the five test files identical, `tui-pty-local-test-support.ts` and 8 other `src/tui` files differ) | —                                                         | **none** of the 94 node bundle logs contains the shard; `build-artifacts`: `✓ … 10567ms`, 1 passed / 12 skipped                                                                                                         | run failure elsewhere                                           |

So the only "upstream control" that can exist for `confirms and renders local shell output…`, `reports a flooded
local-shell control pipe…`, the two `authenticates a manifest-discovered provider…` cases, the console-eval case and
the Ctrl+D session-identity case is one that _runs upstream's files under CI's inputs_ — which is what `controls/`
does. Upstream's planner would have to be asked for the release-only runtime tests to produce one in upstream CI.
