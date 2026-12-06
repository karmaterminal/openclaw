# Named refs (lane shared-state-reopen-trace)

| category                           | ref                                                                                                                                        | full SHA                                                | equality                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- | --------------------------------------------------------------------------- |
| product/base (fork base composite) | karmaterminal/openclaw `16d33a13`                                                                                                          | 16d33a13897316d4cb92949901f57079fbb988f3                | lane branch head at publication; ancestor of 906c2387                       |
| product (candidate 3)              | karmaterminal/openclaw `codeagent/cont-composite-cand3-1598-1599-1600`                                                                     | 906c238733495e06ad961fdc3e5435146ca1f23c                | server branch head == commit (`git ls-remote origin`, 2026-12-06)           |
| product (upstream absorbed)        | openclaw/openclaw `7e596ee0`                                                                                                               | 7e596ee06d73f1f11fa12886d4c11f9507e66c86                | ancestor of 16d33a13 (`git merge-base --is-ancestor`)                       |
| lane safe branch                   | karmaterminal/openclaw `codeagent/shared-state-reopen-trace`                                                                               | 16d33a13897316d4cb92949901f57079fbb988f3 at publication | published unchanged before any evidence commit: local == tracking == server |
| CI/workflow                        | N/A (no dispatch). The red being traced: Mode-B 47623134575 (product 906c2387…, workflow headSha 844e500c3ea3abdaca913a2bbbbc49f84b496c8f) | —                                                       | read from the classification lane's REFS.md                                 |
| presentation                       | N/A                                                                                                                                        | N/A                                                     | source-only trace lane                                                      |
| docs/proof (input evidence)        | karmaterminal/openclaw `codeagent/classify-906c2387-new`                                                                                   | 86a8cd7b0b25efff93707b64459913330fa15c6c                | local == server (`git ls-remote origin`)                                    |

Context only (not authority): upstream `main` at caf8d73cc5203bf28a90c0614a63802c37aeec70 (`git ls-remote upstream`, 2026-12-06).

Byte identity of the named caller's files:

| path                                                                                                                                                                 | 7e596ee0   | 16d33a13   | 906c2387   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ---------- | ---------- |
| `src/agents/subagents/registry/subagent-session-cleanup.ts`                                                                                                          | `75a495ed` | `d1207a0d` | `d1207a0d` |
| `src/gateway/server.agent-execution-shutdown.test.ts` (the arming test; upstream's)                                                                                  | `652dee82` | `652dee82` | `652dee82` |
| `src/gateway/server.sessions.agent-model-catalog.test.ts` (the victim test)                                                                                          | `f78ca61a` | `f78ca61a` | `f78ca61a` |
| `src/auto-reply/continuation/custody/custody-store.ts`                                                                                                               | absent     | `349b16e2` | `349b16e2` |
| `src/auto-reply/continuation/work-store.ts`                                                                                                                          | absent     | `59237ded` | `59237ded` |
| `src/agents/subagents/registry/subagent-registry-maintenance.ts` (second, minor fork reader)                                                                         | `534badd5` | `a84e6fb9` | `a84e6fb9` |
| `src/state/openclaw-state-worker-store.ts`, `-owner.ts`, `src/infra/gateway-state-owner.ts`, `sqlite-worker-broker-reply.ts`, `sqlite-worker-operation-admission.ts` | identical  | identical  | identical  |

Dependency tree: `WORKTREES/cont-v9-sentinel/node_modules` (pnpm-lock blob f180339c072a8010e4b92cfff0fb57ea35030c70, identical at all three
SHAs), hardlinked (`cp -al`, root + 206 nested) into each throwaway checkout by `scripts/mkwt.sh`. No `pnpm install`.
Throwaway checkouts (detached, probe patches only, left in place): `/tmp/ssrt-wt.kMRWIc/{trace,repro}-{16d33a13,906c2387,7e596ee0}`.
Raw evidence dir (left in place): `/tmp/ssrt-ev.a8yKhy`; scripts: `/tmp/ssrt-sc.moCnHA` (copied to `scripts/`).
Runtime: ronan aarch64, Node v26.12.1, `OPENCLAW_VITEST_RUNTIME=node`, `CI=true`, umask 022, `--maxWorkers=1`,
`systemd-run --user --scope -p CPUQuota=200%`, `test/vitest/vitest.gateway-server.config.ts` via `node scripts/run-vitest.mjs`.

GitNexus: `gnx` 1.6.5 (karmaterminal/GitNexus fork CLI at `~/src/gitnexus/gitnexus` via `~/.local/bin/gnx`). `gnx pick 16d33a13 -- <caller files>`:
no fresh index (best: `openclaw-absorb51ff-4b9f10dd` @ 4b9f10dd11, STALE, and the caller file `subagent-session-cleanup.ts` itself differs).
A full analyze is ~4.9 h at openclaw scale (seat-gate.md), so no refresh in this lane; graph answers are leads only and every claim below is
byte-verified against 16d33a13 with git.
