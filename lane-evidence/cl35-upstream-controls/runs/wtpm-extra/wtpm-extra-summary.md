## Extra worker-task-pool.memory samples (rounds 4-9)

| #   | label              | SHA                  | file                                        | loadavg before → after          | peak memory.current | verdict                                            | failing tests |
| --- | ------------------ | -------------------- | ------------------------------------------- | ------------------------------- | ------------------- | -------------------------------------------------- | ------------- |
| 1   | `x4-head-wtpm`     | 16d33a13 (composite) | `src/infra/worker-task-pool.memory.test.ts` | 3.28 2.68 2.07 → 3.12 2.68 2.08 | 1.20 GiB            | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | —             |
| 2   | `x4-upstream-wtpm` | 7e596ee0 (upstream)  | `src/infra/worker-task-pool.memory.test.ts` | 3.12 2.68 2.08 → 2.88 2.65 2.08 | 1.14 GiB            | RED [Test Files 1 failed (1); Tests 1 failed       | 1 passed (2)] | collects a completed large external payload while keeping the bounded worker warm |
| 3   | `x4-fork-wtpm`     | 151019db (fork)      | `src/infra/worker-task-pool.memory.test.ts` | 2.88 2.65 2.08 → 4.30 2.97 2.19 | 1.18 GiB            | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | —             |
| 4   | `x5-head-wtpm`     | 16d33a13 (composite) | `src/infra/worker-task-pool.memory.test.ts` | 4.30 2.97 2.19 → 4.46 3.08 2.24 | 1.04 GiB            | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | —             |
| 5   | `x5-upstream-wtpm` | 7e596ee0 (upstream)  | `src/infra/worker-task-pool.memory.test.ts` | 4.46 3.08 2.24 → 3.84 3.01 2.23 | 1.04 GiB            | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | —             |
| 6   | `x5-fork-wtpm`     | 151019db (fork)      | `src/infra/worker-task-pool.memory.test.ts` | 3.84 3.01 2.23 → 3.57 2.99 2.24 | 1.15 GiB            | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | —             |
| 7   | `x6-head-wtpm`     | 16d33a13 (composite) | `src/infra/worker-task-pool.memory.test.ts` | 3.57 2.99 2.24 → 3.36 2.98 2.25 | 1.05 GiB            | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | —             |
| 8   | `x6-upstream-wtpm` | 7e596ee0 (upstream)  | `src/infra/worker-task-pool.memory.test.ts` | 3.36 2.98 2.25 → 3.30 2.98 2.26 | 1.05 GiB            | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | —             |
| 9   | `x6-fork-wtpm`     | 151019db (fork)      | `src/infra/worker-task-pool.memory.test.ts` | 3.30 2.98 2.26 → 3.30 3.00 2.28 | 1.19 GiB            | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | —             |
| 10  | `x7-head-wtpm`     | 16d33a13 (composite) | `src/infra/worker-task-pool.memory.test.ts` | 3.30 3.00 2.28 → 3.01 2.95 2.27 | 1.15 GiB            | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | —             |
| 11  | `x7-upstream-wtpm` | 7e596ee0 (upstream)  | `src/infra/worker-task-pool.memory.test.ts` | 3.01 2.95 2.27 → 3.27 3.01 2.31 | 1.17 GiB            | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | —             |
| 12  | `x7-fork-wtpm`     | 151019db (fork)      | `src/infra/worker-task-pool.memory.test.ts` | 3.27 3.01 2.31 → 2.95 2.96 2.30 | 1.18 GiB            | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | —             |
| 13  | `x8-head-wtpm`     | 16d33a13 (composite) | `src/infra/worker-task-pool.memory.test.ts` | 2.95 2.96 2.30 → 2.66 2.90 2.29 | 1.05 GiB            | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | —             |
| 14  | `x8-upstream-wtpm` | 7e596ee0 (upstream)  | `src/infra/worker-task-pool.memory.test.ts` | 2.66 2.90 2.29 → 2.36 2.82 2.28 | 1.05 GiB            | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | —             |
| 15  | `x8-fork-wtpm`     | 151019db (fork)      | `src/infra/worker-task-pool.memory.test.ts` | 2.36 2.82 2.28 → 2.40 2.81 2.28 | 1.13 GiB            | RED [Test Files 1 failed (1); Tests 1 failed       | 1 passed (2)] | collects a completed large external payload while keeping the bounded worker warm |
| 16  | `x9-head-wtpm`     | 16d33a13 (composite) | `src/infra/worker-task-pool.memory.test.ts` | 2.40 2.81 2.28 → 2.29 2.77 2.28 | 1.15 GiB            | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | —             |
| 17  | `x9-upstream-wtpm` | 7e596ee0 (upstream)  | `src/infra/worker-task-pool.memory.test.ts` | 2.29 2.77 2.28 → 1.99 2.68 2.25 | 1.15 GiB            | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | —             |
| 18  | `x9-fork-wtpm`     | 151019db (fork)      | `src/infra/worker-task-pool.memory.test.ts` | 1.99 2.68 2.25 → 1.76 2.60 2.23 | 1.07 GiB            | PASS [Test Files 1 passed (1); Tests 2 passed (2)] | —             |

## Extra-sample aggregate

| file                                        | SHA                  | runs | red | verdicts                      | failing names (count/runs)                                                              | CI names reproduced                                                                              |
| ------------------------------------------- | -------------------- | ---- | --- | ----------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `src/infra/worker-task-pool.memory.test.ts` | 16d33a13 (composite) | 6    | 0   | PASS PASS PASS PASS PASS PASS | —                                                                                       | 0/1 (missing: collects a completed large external payload while keeping the bounded worker warm) |
| `src/infra/worker-task-pool.memory.test.ts` | 7e596ee0 (upstream)  | 6    | 1   | RED PASS PASS PASS PASS PASS  | collects a completed large external payload while keeping the bounded worker warm (1/6) | 1/1                                                                                              |
| `src/infra/worker-task-pool.memory.test.ts` | 151019db (fork)      | 6    | 1   | PASS PASS PASS PASS RED PASS  | collects a completed large external payload while keeping the bounded worker warm (1/6) | 1/1                                                                                              |

## Runtime proof

```
node_on_path: {'v26.12.1': 18}
in-scope probe (version, bun, execPath):
  ('v26.12.1', 'null', '/home/figs/.nvm/versions/node/v26.12.1/bin/node') 18
exe paths observed in scope cgroup.procs (runs):
  /home/figs/.nvm/versions/node/v26.12.1/bin/node 18
  /usr/bin/bash 18
  /home/figs/flesh_beast_best_beast/source/WORKTREES/cl35-ctl.xmFOUF/wt-head/node_modules/.pnpm/@esbuild+linux-arm64@0.28.2/node_modules/@esbuild/linux-arm64/bin/esbuild 6
  /home/figs/flesh_beast_best_beast/source/WORKTREES/cl35-ctl.xmFOUF/wt-upstream/node_modules/.pnpm/@esbuild+linux-arm64@0.28.2/node_modules/@esbuild/linux-arm64/bin/esbuild 6
  /home/figs/flesh_beast_best_beast/source/WORKTREES/cl35-ctl.xmFOUF/wt-fork/node_modules/.pnpm/@esbuild+linux-arm64@0.28.2/node_modules/@esbuild/linux-arm64/bin/esbuild 6
```
