# The shard before this run

## `compact-small-dist-2` in Mode-B (karmaterminal/openclaw-bootstrap `openclaw-local-ci.yml`)

| run                | product SHA            | job `dist(compact-small-dist-2,compact-small-dist-1)`          | what the shard did                                                                                                                                                                                                                           |
| ------------------ | ---------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 47289609667 (this) | `16d33a13`             | failure                                                        | 99 tests: 92 pass, **6 fail** (all `timed out waiting for PTY exit`), 1 skip; gate 436 s                                                                                                                                                     |
| 47278966716        | `16d33a13`             | (job never reached: run failed earlier / no dist job recorded) | —                                                                                                                                                                                                                                            |
| 47101179775        | `abd870c5`             | failure                                                        | **pretest-build failed** (`failure_phase: pretest-build`, `pnpm build` rc 1 after 4m51s); the TUI tests never ran (`history/run-47101179775-…result.json`)                                                                                   |
| 47053171679        | `abd870c5`             | failure                                                        | same product SHA; artifact expired (404)                                                                                                                                                                                                     |
| 46821957748        | `92e27f80`             | failure                                                        | infra: `FATAL: corepack@0.36.0 download failed` (`history/run-46821957748-…fatal-lines.txt`)                                                                                                                                                 |
| 46491089202        | `151019db` (fork base) | failure                                                        | 99 tests: 97 pass, **1 fail**: `tui-console-pty` `timed out waiting for "gateway connected"` (the 20 s startup wait, not the 4 s exit wait); `tui-pty-local` and `tui-session-identity-pty` green (`history/run-46491089202-…tui-lines.txt`) |

So the six-timeout signature of 47289609667 has one prior data point with the TUI tests actually running
(151019db, 11-30), and there the four `tui-pty-local` tests and the Ctrl+D session-identity test passed.
No Mode-B run has ever been green on this shard.

## Upstream's own CI for `7e596ee0`

- The push-triggered `CI` run for `7e596ee0` itself (46362771364) was **cancelled** (superseded); its
  check-runs show 76 success / 166 skipped, none a node test shard (`history/upstream-7e596ee0-check-runs.tsv`).
- Upstream push CI on main skips the node shards anyway (run 46362995219 for the direct child `fcf00151`:
  40 jobs skipped, 1 success). Upstream validates main with **hourly scheduled** `CI` runs
  (`history/upstream-main-ci-scheduled-1129-1130.tsv`), every one of them `failure` at the run level.
- The scheduled runs bracketing `7e596ee0`: 46359948614 at `07b586a7` (9 commits before, 05:29Z) and
  46368886561 at `ba10ce4b` (21 commits after, 06:47Z). Both have **zero diff** against `7e596ee0` in
  `src/tui/**`, `test/vitest/vitest.tui-pty.config.ts`, `test/vitest/vitest.test-shards.mjs`,
  `test/setup-openclaw-runtime.ts` and `src/cli/tui-cli.ts`. Their node bundles are named
  `checks-node-compact-small-N` / `compact-large-N` (blacksmith profile); the bundle carrying
  `core-runtime-tui-pty` is located by grepping the job logs (see `upstream-ci-control.md`).
