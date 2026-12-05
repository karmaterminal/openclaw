# tui-pty-exit-wait — output

Lane `codeagent/tui-pty-exit-wait` on `karmaterminal/openclaw`, base composite
`16d33a13897316d4cb92949901f57079fbb988f3`. Source and local focused proofs only: **no Mode-B, no dispatch,
no deploy, no PR, `src/skills/**` untouched.** Fix commit `bb847cd6e3493846440f4a73165bba8a29ffe39d`; the
branch head is the evidence commit on top of it (named in COMPLETE).

## Named refs

| category | ref |
| --- | --- |
| product / base | `karmaterminal/openclaw` `16d33a13897316d4cb92949901f57079fbb988f3` (composite; lane parent) |
| lane branch | `codeagent/tui-pty-exit-wait`; fix `bb847cd6e3493846440f4a73165bba8a29ffe39d`; local == `origin` at every push (checked with `git fetch` + `rev-parse`) |
| upstream control / fork base | `7e596ee06d73f1f11fa12886d4c11f9507e66c86` / `151019dbc95e8ee937afd07ba60759cd1ec2d14e` (every file this lane touches or diagnoses is byte-identical at both) |
| CI / workflow ref | N/A (no Mode-B dispatched; the red run studied is 47289609667, product `16d33a13…`, workflow `844e500c3ea3abdaca913a2bbbbc49f84b496c8f`) |
| presentation ref | N/A |
| docs / proof ref | `lane-evidence/tui-pty-exit-wait/` on the lane branch; raw temp roots `/tmp/tui-pty-exit-wait.baseline.zWp1Xa`, `/tmp/oc-focused.*` left in place |

## Diagnosis

- **Where the deadline lives:** `src/tui/tui-pty-test-support.ts:383-388` `waitForExit(timeoutMs = opts.exitTimeoutMs)`
  → `waitFor` polling `exitEvent` every 25 ms (`:204-231`); the error raised is `timed out waiting for PTY exit` at `:387`
  from the tick at `:224`. Budget: `exitTimeoutMs: 4_000` (console `:99`, `LOCAL_EXIT_TIMEOUT_MS` local `:98`,
  `EXIT_TIMEOUT_MS` harness fixture `tui-pty-harness-fixture-test-support.ts:37`).
- **What it waits on:** `pty.onExit` (`:376-381`), i.e. node-pty's exit event, which fires when the child exits and
  the PTY socket closes (node-pty destroys the socket at most 200 ms after `waitpid`). PTY EOF is not the slow part:
  the measured gap from the TUI's terminal-restore chunk to `onExit` is ~90 ms (`traces/*.txt`).
- **The ≈4 s mechanism:** the child really had not exited. `src/tui/tui.ts` `requestExit` → `beginTuiShutdown`
  (`src/tui/tui-shutdown.ts`) awaits `stopCommandScopes` + `stopClient` **before** `stopTui` restores the terminal;
  `stopCommandScopes` is `Promise.allSettled([..., autocompleteReady])`, and `autocompleteReady` is
  `ensureTool("fd")` (`src/agents/utils/tools-manager.ts`) started at TUI startup (upstream #168587 made shutdown
  await it). With a fresh `OPENCLAW_STATE_DIR` the agent bin dir `<state>/agents/main/agent/bin` is empty; if no
  `fd`/`fdfind` answers `--version` on PATH and `OPENCLAW_OFFLINE` is unset, `ensureTool` downloads fd from GitHub
  (API 10 s timeout, asset 120 s, extract 60 s). The ARC runner image (`openclaw-bootstrap`
  `deploy/arc-runner/Dockerfile`) ships ripgrep but **no fd**, and the Dockerfile itself records flaky pod egress.
  So every red TUI was mid-download when `/exit`, Ctrl+D or SIGTERM arrived, and the 4 s budget expired while
  shutdown waited on the network; the frame never advanced because the terminal restore comes after.
- **Why those six and not the others** (`lane-evidence/tui-pty-exit-wait/ci-reds.md`): all six reds are
  fresh-state-dir tests with an explicit `waitForExit`; every explicit exit sharing the default state dir passed
  (fd cached after the first install), and the one fresh-state explicit exit that already set `OPENCLAW_OFFLINE=1`
  (upstream's `tui-reset-transition-pty`) passed. Three fresh-state explicit exits passed (chat/terminal/history):
  their downloads finished inside lifetime + 4 s. Pod network state during the run is not recorded, so the per-test
  variance is consistent with, not proven by, the Dockerfile's egress notes.
- **Local reproduction without load** (ronan, `fdfind` hidden via `unshare -rm` bind-mount, temporary uncommitted
  timestamps `traces/trace-instrumentation.patch`): `ensureTool(fd) install start` at startup; `/exit` +0.18 s;
  `requestExit` +0.20 s; `install done` +0.70 s and only then `command scopes and client settled` → `tui stopped`
  +0.80 s → `onExit` +0.90 s. With `OPENCLAW_OFFLINE=1`: install skipped, `onExit` 0.19 s after `requestExit`.
- The attr lane's "co-scheduled heavy pod / slow PTY teardown" framing is not supported: the body ran at normal speed
  and the wait is network-bound inside the child, not CPU or PTY teardown.

## Classification

**Upstream fixture issue.** `tui-pty-test-support.ts`, the three test files, `tui-pty-harness-fixture-test-support.ts`,
`tui-pty-local-test-support.ts`, `tui.ts`/`tui-shutdown.ts`/`tools-manager.ts` are byte-identical at `7e596ee0` and
`151019db` (the fork's only delta in this area, `tui-pty-local.e2e.test.ts` vs `7e596ee0`, is upstream's later
refactor, not a fork change). Upstream already applied this exact cure per test in `tui-reset-transition-pty`.
Worth proposing upstream later (not posted): (1) the harness default below; (2) product-side, `/exit` should not wait
on a best-effort network tool install and should restore the terminal first — abort `ensureTool` via the exit signal
or drop it from the awaited set with an abort; that is an upstream design decision (#168587) and is **not** changed
here.

## What changed (`bb847cd6e3`, 3 files, +65/−1)

- `src/tui/tui-pty-test-support.ts` `resolvePtyStartOptions`: `OPENCLAW_OFFLINE: "1"` between `process.env` and
  `opts.env` (callers can still override). One owner for every PTY child (`startPty`, `startRuntimePty`), so the
  console, local, identity and harness fixtures all inherit it. The 4 s budget is unchanged: a hung child still fails.
- `src/tui/tui-reset-transition-pty.e2e.test.ts`: removed the per-test `OPENCLAW_OFFLINE: "1"` the harness now owns.
- `src/tui/tui-pty-harness.e2e.test.ts`, two cases:
  - **failing-first:** "exits inside the budget while the autocomplete tool install cannot finish" — stub `fd`/`fdfind`
    exiting 1 on PATH, fresh `OPENCLAW_STATE_DIR`, and the test holds the product's own install lock
    (`acquireFileLock(<bin>/fd)`) so `installTool` can never settle; `/exit` must still exit 0 within `waitForExit()`.
  - **hang still fails:** "still fails the exit wait when the child never exits" — a real `node -e setInterval` child,
    `exitTimeoutMs: 300`, `waitForExit` rejects with `timed out waiting for PTY exit`, then `forceKill`.

## Validation (ci: focused-only)

- **RED → GREEN at the real seam:** with only the helper default reverted, the new case fails `timed out waiting for
  PTY exit` at `tui-pty-test-support.ts:387` in 7016 ms (`runs/red-targeted.txt`); with it, 2713 ms
  (`runs/green-targeted.txt`). The hang case is green both ways (395 / 380 ms).
- **Revert-proof:** `oc-focused --revert-proof 16d33a13 --revert src/tui/tui-pty-test-support.ts
  src/tui/tui-pty-harness.e2e.test.ts` → **PROVEN**: GREEN 47/47 at HEAD, RED 1 failed / 46 passed with the helper
  reverted, the one red being the new case (6047 ms) (`rounds/revert-proof.txt`).
- **Five focused rounds at HEAD** (`oc-focused`, `vitest.tui-pty.config.ts`, `--maxWorkers=1`, umask 0022,
  `systemd-run --user --scope -p CPUQuota=200%`, `OPENCLAW_TUI_PTY_INCLUDE_LOCAL=1 OPENCLAW_TUI_PTY_USE_BUILT_CLI=1`,
  dist built here with `VITEST=1 OPENCLAW_BUILD_PRIVATE_QA=0 pnpm build`, rc 0) on the three workorder files + the
  harness file, 76 tests each (`rounds/round-{1..5}.txt`):

  | round | verdict | note |
  | --- | --- | --- |
  | 1 | PASS 76/76 | built-CLI auth cases 11.3 s / 14.3 s |
  | 2 | PASS 76/76 | |
  | 3 | PASS 76/76 | |
  | 4 | RED 75/76 | `tui-pty-harness` "reconciles active, replacement, and terminal runs after reconnect history": `expected completed synchronized frame` (`tui-pty-terminal-evidence-test-support.ts:240`) at 42.5 s vs 37.4–38.0 s green in the other rounds and 31.9 s in CI; a frame-wait test untouched by this change, which only adds an env var read by tools-manager. Pre-existing timing margin, **not cleared, not this lane's**. |
  | 5 | PASS 76/76 | |

  All six CI-red tests passed in all five rounds (the six were the only reds; they are green here with the
  harness default, including the two SIGTERM auth cases through the built `openclaw.mjs`).
- **Console with `fdfind` hidden** (the CI-shaped host): base 2885 ms with a real GitHub download inside the exit;
  HEAD 2362 ms, no install (`runs/base-console-fdfind-hidden.txt`, `runs/head-console-fdfind-hidden.txt`).
- **Static:** `run-format.mts --check` on the 3 files clean; `run-tsgo.mjs -p test/tsconfig/tsconfig.core.test.other.json`
  rc 0; `run-lint.mts` (ran as a full repo lint) reports **0 findings in the 3 changed files** and 22 pre-existing
  `max-lines` errors in files unchanged from the base and byte-identical upstream (`runs/lint.txt`); the error set is
  therefore identical at base by construction.
- Not done: no Mode-B, no Gate 3g, no whole-shard replay. The pod's network state at 47289609667 is inferred, not
  observed; a same-pod rerun at a head carrying this fix is what would close that.

## Exact commands (drivers in `/tmp/tui-pty-exit-wait.baseline.zWp1Xa/`)

```
# baseline / fdfind hidden
systemd-run --user --scope -q -p CPUQuota=200% unshare -rm --propagation private bash -c \
  'mount --bind /dev/null /usr/bin/fdfind && exec ~/.local/bin/oc-focused src/tui/tui-console-pty.e2e.test.ts'
# targeted RED/GREEN
node scripts/run-vitest.mjs run --config test/vitest/vitest.tui-pty.config.ts --maxWorkers=1 \
  src/tui/tui-pty-harness.e2e.test.ts -t "tool install cannot finish|child never exits"
# five rounds + revert-proof
bash five-rounds.sh <out>   # oc-focused on the 4 files, CI env for the local file
OPENCLAW_TUI_PTY_INCLUDE_LOCAL=1 OPENCLAW_TUI_PTY_USE_BUILT_CLI=1 ~/.local/bin/oc-focused \
  --revert-proof 16d33a13897316d4cb92949901f57079fbb988f3 --revert src/tui/tui-pty-test-support.ts \
  src/tui/tui-pty-harness.e2e.test.ts
```

Dependencies: `node_modules` here is a `cp -al` copy of `WORKTREES/cont-v9-sentinel` (lock sha256
`15febdc4…` == this base), root + 206 nested; the setup hook's symlink to `source/openclaw` had a different lock and
a symlinked sentinel resolved `@openclaw/*` into the sentinel's own `packages/`. No `pnpm install` was run.
