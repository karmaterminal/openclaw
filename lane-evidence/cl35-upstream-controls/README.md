# cl35-upstream-controls — upstream controls for Mode-B 47289609667 `compact-large-35`

Evidence-only lane (deep-dive-3 F-CF-10). No product change, no PR, no Mode-B dispatch, no deploy.
Status: WIP (interleaved baseline running; this file is updated as rows land).

## Named refs

| category                       | ref                                                                                                        | full SHA                                                                                                                      | local / tracking / server                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| product (composite, red in CI) | `16d33a13`                                                                                                 | `16d33a13897316d4cb92949901f57079fbb988f3`                                                                                    | lane worktree HEAD = origin/codeagent/cl35-upstream-controls = server (all `16d33a13…`) at publication                |
| upstream base                  | `7e596ee0`                                                                                                 | `7e596ee06d73f1f11fa12886d4c11f9507e66c86`                                                                                    | control worktree `wt-upstream` (detached); ancestor of the composite                                                  |
| fork base (cont-v9)            | `151019db`                                                                                                 | `151019dbc95e8ee937afd07ba60759cd1ec2d14e`                                                                                    | control worktree `wt-fork` (detached); ancestor of the composite                                                      |
| lane branch                    | `codeagent/cl35-upstream-controls`                                                                         | published unchanged at `16d33a13…` before any evidence commit                                                                 | local = tracking = server verified by `git ls-remote`                                                                 |
| CI / workflow                  | Mode-B run 47289609667 (`openclaw-local-ci.yml`, karmaterminal/openclaw-bootstrap)                         | workflow `headSha` `844e500c3ea3abdaca913a2bbbbc49f84b496c8f` (branch `ronan/modeb-pin-844e500c`), product `-f ref=16d33a13…` | read via `gh run view --json headSha`                                                                                 |
| presentation                   | N/A                                                                                                        | N/A                                                                                                                           | N/A                                                                                                                   |
| docs / proof                   | frond-scribe `evidence/gates/modeb-47289609667/RECEIPT.md`                                                 | repo HEAD `f235295b8dc4ba7f5b40ee61b732319866abc1c1` at read time                                                             | read via `gh api` (local clone was behind)                                                                            |
| red job artifact               | `receipt-47289609667.DdmW/agg/openclaw-local-ci-batch-local-batch-063-16d33a138973/node-compact-large-35/` | `summary.json` sha = `16d33a13…`, rc=1, 12762 passed / 23 failed                                                              | local archive                                                                                                         |
| dependency tree                | `pnpm-lock.yaml` sha256 `15febdc4ab511c01…` identical at all three SHAs                                    | hard-linked (`cp -al`) from `WORKTREES/cont-v9-sentinel` (same lock) into every control worktree                              | the dispatcher's `node_modules` symlink points at `source/openclaw` whose lock differs (`2994ee74…`); it was not used |

## CI facts for the red shard (from the artifact)

- Runner `oc-8cpu-32gb-dx6fd-runner-f47fk` (ARC pod, `in_pod: true`), x86_64 AMD Ryzen 9 5900HX, host 16 CPU / 62 GB,
  pod `cgroup memory.max 34359738368` (32 GiB), pod CPU request 8. `=== ENV` line: `node=v26.12.1 npm=11.20.0 pnpm=12.15.0`.
- The shard's four plans ran **serially**, each with `[test] inner parallelism 1`:
  `core-unit-fast-2` (09:30:57, 218 s) → `core-runtime-infra-storage-state-19` (09:34:39, 432 s) →
  `core-runtime-infra-system-runtime-2` (09:42:00, 1351 s) → `agentic-control-plane-http-plugin-ws` (10:04:35…).
- Resource snapshot at start: loadavg `8.62 5.16 4.67`, host free 45.1 GB, `availableMemoryBytes` 32.08 GB
  (= limit − ~2.3 GB charge); at end: loadavg `4.4 4.86 5.86`, host free 46.6 GB, available 32.79 GB.
- All seven test files are byte-identical at `16d33a13`, `7e596ee0` and `151019db` (blob ids in `ci-failures.md`).
  The only composite diff in the code these tests drive is `src/infra/package-update-lifecycle.ts` (+4/−1, compiler
  args), which `package-update-permission-drift.test.ts` does not import.

## CI failing tests and first errors (23 rows, 7 files) — see `ci-failures.md`.

## Control method

`oc-focused` (planner-routed config, `--maxWorkers=1`, `umask 0022`, `FORCE_COLOR` unset, `NO_COLOR=1 FORCE_COLOR=0`),
Node v26.12.1 first on `PATH` + `OPENCLAW_VITEST_RUNTIME=node`, inside
`systemd-run --user --scope -p CPUQuota=200% -p MemoryMax=32G` (leaf `memory.max` = 34359738368, the pod's value).
A watcher records every `/proc/<pid>/exe` seen in the scope's `cgroup.procs` (runtime proof) and peak `memory.current`;
`cat /proc/loadavg` is logged before and after each run. A host-memory probe
(`isMemoryPressureHigh()`, `readProcessMemory()`, `process.version`, `process.versions.bun`) runs in the same scope
before Vitest. Runner: `control-scripts/run-control.sh`; sequence: `control-scripts/baseline-sequence.sh`
(rounds 1–3, per file head then upstream; `worker-task-pool.memory` also fork).

## Mechanism found for the four `update-startup*` files (see `mechanism-update-startup.md`)

A finite leaf-cgroup `memory.max` (any value ≥ 5 GiB; the pod has 32 GiB) is sufficient on its own. No memory pressure
is needed: with `MemoryMax=32G` and ~1.8 GB in the scope the same CI test names go red; with the limit removed they pass.
