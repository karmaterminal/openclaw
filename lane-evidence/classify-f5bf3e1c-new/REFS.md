# Named refs (lane classify-f5bf3e1c-new)

| category                 | ref                                                                   | full SHA                                                                            | equality                           |
| ------------------------ | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------- |
| product/base (candidate) | karmaterminal/openclaw f5bf3e1c                                       | f5bf3e1c1897d26673ff1bf0812c24a076ccf2ed                                            | local == origin == server (gh api) |
| product controls         | 16d33a13 (base composite) / 7e596ee0 (upstream main absorbed)         | 16d33a13897316d4cb92949901f57079fbb988f3 / 7e596ee06d73f1f11fa12886d4c11f9507e66c86 | both ancestors of f5bf3e1c         |
| lane safe branch         | codeagent/classify-f5bf3e1c-new                                       | f5bf3e1c1897d26673ff1bf0812c24a076ccf2ed at publication                             | local == tracking == server        |
| CI/workflow              | openclaw-bootstrap ronan/modeb-pin-844e500c (run 47583451078 headSha) | 844e500c3ea3abdaca913a2bbbbc49f84b496c8f                                            | per DISPATCH.md and run headSha    |
| presentation             | N/A                                                                   | N/A                                                                                 | source-only classification lane    |
| docs/proof (evidence)    | openclaw-bootstrap codeagent/modeb-cand-f5bf3e1c                      | 1957dd534305587bef02436bf8bfb4ec687ddf6b                                            | checked out at that SHA (sparse)   |

Dependency tree: WORKTREES/cont-v9-sentinel (pnpm-lock sha256 15febdc4ab511c01… == f5bf3e1c == 16d33a13 == 7e596ee0; pnpm-lock blob f180339c), hardlinked (cp -al, root + 206 nested) into each checkout. No pnpm install.
Runtime: Node v26.12.1 (CI's), OPENCLAW_VITEST_RUNTIME=node, umask 022, one worker, systemd-run CPUQuota=200%.
