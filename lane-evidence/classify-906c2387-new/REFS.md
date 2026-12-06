# Named refs (lane classify-906c2387-new)

| category                 | ref                                                                     | full SHA                                                                            | equality                                                          |
| ------------------------ | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| product/base (candidate) | karmaterminal/openclaw `codeagent/cont-composite-cand3-1598-1599-1600`  | 906c238733495e06ad961fdc3e5435146ca1f23c                                            | local == server branch head == commit (gh api)                    |
| product controls         | 16d33a13 (fork base composite, B) / 7e596ee0 (upstream main absorbed)   | 16d33a13897316d4cb92949901f57079fbb988f3 / 7e596ee06d73f1f11fa12886d4c11f9507e66c86 | both ancestors of 906c2387; both resolved on server               |
| lane safe branch         | karmaterminal/openclaw `codeagent/classify-906c2387-new`                | 906c238733495e06ad961fdc3e5435146ca1f23c at publication                             | local == tracking == server (published unchanged before evidence) |
| CI/workflow              | openclaw-bootstrap `ronan/modeb-pin-844e500c` (run 47623134575 headSha) | 844e500c3ea3abdaca913a2bbbbc49f84b496c8f                                            | branch head == run head_sha (gh api); run conclusion failure      |
| presentation             | N/A                                                                     | N/A                                                                                 | source-only classification lane                                   |
| docs/proof (evidence)    | openclaw-bootstrap `codeagent/modeb-cand3-906c2387`                     | d07327de0ca2995ea682d8b058eaa1efbd0d1b4e                                            | local == server; read with `git show d07327de:<path>`             |

Context only (not authority for the drift point): upstream `main` at 74f6107a4f38e205b39d81730ef11172f3cba01d (fetched 2026-12-06).

Dependency tree: `WORKTREES/cont-v9-sentinel` (pnpm-lock blob f180339c, sha256 15febdc4ab511c01…, identical at 906c2387,
16d33a13 and 7e596ee0), hardlinked (`cp -al`, root + 206 nested) into each checkout. No `pnpm install`.
Checkouts: lane worktree (906c2387); `/tmp/classify-906c2387-wt.qF9xQn/{16d33a13,7e596ee0}` (detached, clean);
`/tmp/classify-906c2387-wt.qF9xQn/probe-906c2387` (906c2387 + timing probe in the continue-work-token test only);
`/tmp/classify-906c2387-wt.qF9xQn/probe1599-906c2387` (906c2387 + call recorder in `clearAgentDatabaseLeaseVerifications` only).
Runtime: ronan aarch64, Node v26.12.1 (CI's), `OPENCLAW_VITEST_RUNTIME=node`, umask 022, one worker, `systemd-run --user --scope -p CPUQuota=200%`.
