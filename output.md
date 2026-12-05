# classify-1598-reds — lane report

Classify the two reds of Mode-B run 47564448405 (focused `compact-small-dist-2` check of openclaw#1598 at `bb847cd6`).
Read-only lane: Mode-B logs and artifacts, product source, local focused runs. No dispatch, rerun, cancel or merge.
Evidence index: `lane-evidence/classify-1598-reds/README.md`.

## Named refs

| ref | value | local = tracking = server |
| --- | --- | --- |
| product (candidate head, #1598) | `karmaterminal/openclaw@bb847cd6e3493846440f4a73165bba8a29ffe39d` | lane worktree HEAD; equals the run's `ref`/`sha` |
| product base (pre-#1598) | `16d33a13897316d4cb92949901f57079fbb988f3` | detached worktree `/tmp/classify-1598-base-16d33a13.JSiyVE`; equals runs 47289609667/47370028508/47524834524 `ref` |
| upstream ratchet base (context only) | `7e596ee06d73f1f11fa12886d4c11f9507e66c86` | the static job's `--base`; `tui-console-pty.e2e.test.ts` is byte-identical there |
| lane safe branch | `codeagent/classify-1598-reds` | published at `bb847cd6` before any evidence commit; the evidence commit SHA is in the COMPLETE line and `git log` |
| CI / workflow | `karmaterminal/openclaw-bootstrap@e7de7876c29ba83a2b55ef9b5ccfdf87bef132e1` (`scribe/modeb-pin-844e500c-upstream-7e596ee0`), run 47564448405 | from `aggregate-summary.json.workflow_sha` and `gh run view --json headSha` |
| prior Mode-B runs read | 47289609667 (workflow `844e500c3ea3abdaca913a2bbbbc49f84b496c8f`), 47370028508 (`e7de7876…`), 47524834524 (`102362465e2b2a95fde3ea6f89f7db1b0ea7844b`) | artifacts downloaded, see evidence |
| presentation | N/A | |
| docs / proof | `lane-evidence/classify-1598-reds/` on this branch; raw roots `/tmp/classify-1598-reds.ZjEuJr`, `/tmp/classify-1598-base-16d33a13.JSiyVE` left in place | |

## Red 1 — `static gates (bb847cd6e349)` on emeric: two failing ratchets, not one

The static artifact (`static-check-checks-baseline-ratchets.log`) ends with `failed:1 test-lines` and `failed:1 database-worker`.

### 1a. `database-worker` — CI-ENV (network), confirms 🌿's classification

```
[database-worker] [database-worker-phase] {"phase":"base.lookup","sinceMainMs":60044.854363}
[database-worker] fatal: unable to access 'https://github.com/karmaterminal/openclaw.git/': Failed to connect to github.com:443 after 133457 ms: Could not connect to server
[database-worker] fatal: could not fetch 3efe7eb36e8b396d3b61ca3c5604b037f410a265 from promisor remote
[database-worker] [database-worker-phase] {"phase":"ratchet.terminal","outcome":"failure","sinceMainMs":357239.578348}
[database-worker] spawnSync git EPIPE
```

The job ran on `emeric` (runner name `emeric`, `user=figs arch=x86_64 cpus=20 mem=62GB`). emeric's uplink is wifi only:
default route `via 10.0.0.1 dev wlan0` (SSID `FIGS_MLO`, Wi-Fi 7 MLO, 6375 MHz / 320 MHz); `enp91s0` is `10.250.0.2/30`, a
point-to-point cable to silas, not an internet path. Its journal (UTC) has exactly one AP loss that day, inside the static job:

| time (UTC) | emeric event |
| --- | --- |
| 20:34:52 … 20:36 | 719 kernel `iwlwifi … missed beacons exceeds threshold` warnings (71 / 586 / 63 per minute) |
| 20:36:06 | `wlan0: Connection to AP 74:fe:ce:b6:26:7f lost`; wpa `CTRL-EVENT-DISCONNECTED reason=4 locally_generated=1` |
| 20:36:21 | NetworkManager `activated -> failed (reason 'ssid-not-found')`, state `CONNECTED_LOCAL` |
| 20:36:25 | reassociated, DHCP lease back; 20:36:39 `CONNECTED_GLOBAL` |

Static job timeline (gate start `20:19:03Z`; row starts after `check-lint` are not timestamped in the GitHub log, so they are
reconstructed from `static-checks.json` row durations, whose sum reproduces the gate's 1311 s exactly): `checks-baseline-ratchets`
≈ 20:31:26–20:39:31Z; `database-worker` reached `base.lookup` at +60.0 s (≈ 20:32:26Z) and failed at +357.2 s (≈ 20:37:23Z);
a connect that fails "after 133457 ms" therefore began ≈ 20:35:10Z, during the beacon loss, and spanned the AP loss.
Classification: **CI-ENV**, infra; not a ratchet violation. emeric is on wifi today, and it was the only AP loss of the day.
Side observation, not acted on: emeric resolves `github.com` to `4.236.95.112` (not a GitHub `140.82/16` address); reachability
at 21:10Z was fine (`http=200 connect=0.03s`).

### 1b. `test-lines` — composite-only, caused by #1598 (fixture-regression-from-#1598, static ratchet)

```
[test-lines] Net test lines: +138938; allowance: 400; allocation credit: 138505.
[test-lines] Delete or consolidate tests to remove 33 lines, or add a justified config/test-lines-allocations/<change>.txt record of 138538 and state the reason in the PR.
```

At `16d33a13` (run 47524834524 static artifact): `Test lines OK. Net test lines: +138879; allowance: 400; allocation credit: 138505.`
The delta, +59, is exactly #1598's net test lines (`tui-pty-harness.e2e.test.ts` +60, `tui-reset-transition-pty.e2e.test.ts` −1).
This red is deterministic and not network: #1598 cannot go static-green as-is. It needs either ≥33 fewer test lines or a
`config/test-lines-allocations/<change>.txt` record of `138538` with the reason. Posted as TROUBLE to #sprites during the lane.

## Red 2 — `compact-small-dist-2` / `tui-console-pty`: `timed out waiting for "gateway connected"`

Facts from the run: job 145821333390 on ARC pod `oc-8cpu-32gb-dx6fd-runner-bln4b` (`user=runner arch=aarch64 cpus=20 mem=121GB`,
8-CPU/32-GB runner class), shard `core-runtime-tui-pty`, `Start at 20:52:37`, `Duration 361.41s`, `Tests 1 failed | 99 passed | 1 skipped (101)`.
The test took `20191ms`; the error is thrown at `src/tui/tui-pty-test-support.ts:411` (`waitForVisibleOutput` onTimeout) via the
`waitFor` tick at `:224`, after the test's `run.waitForOutput("gateway connected", 20_000)`. The PTY output the error embeds is
**empty**: the child wrote no bytes in 20 s; it never rendered its first frame ("connecting").

**Outcome: `shared`. Cause class: `CI-ENV`** — under a CI environment the PTY child is a Node process that transpiles the whole
`src/cli/tui-cli.ts` import graph through tsx/esbuild before its first frame, which takes ≈ 18–20 s against a fixed 20 s budget;
locally the same child is the pinned Bun runtime and boots in 1.5 s. The condition is identical at the base SHA. **#1598's
`OPENCLAW_OFFLINE=1` is not implicated.** The fragile budget is upstream-carried (upstream test file, unchanged).

### Evidence

Mode-B history of this one test (all four runs on Node, `CI=true`, dist shard, `OPENCLAW_TUI_PTY_USE_BUILT_CLI=1`):

| run | product | pod / arch | console test | neighbors (`picker-cancel` modifyOtherKeys) | local-mode `chat` alias |
| --- | --- | --- | --- | --- | --- |
| 47289609667 | 16d33a13 | gvtjd, x86_64 i9-14900KS | **× 18475 ms** on *exit* (frames show `gateway connected`; connect ≈ 14.3 s) | 1836 / 1926 ms | 6930 ms |
| 47370028508 | 16d33a13 | aarch64 | ✓ 20701 ms (connect < 20 s by ≈ 0.3 s) | 2063 / 2020 ms | 5598 ms |
| 47524834524 | 16d33a13 | x86_64 Ryzen 9 5900HX | ✓ 19278 ms (connect ≈ 18.8 s) | 3435 / 3419 ms | 9626 ms |
| 47564448405 | bb847cd6 | bln4b, aarch64 | **× 20191 ms** on connect (no output) | 2067 / 2105 ms | n/a |

The console test is 10× slower than its neighbors on every pod and every architecture, at both SHAs, within ±1.5 s of the budget.

Local focused runs on ronan (`oc-focused`, `vitest.tui-pty.config.ts`, `--maxWorkers=1`, `systemd-run --user --scope -p CPUQuota=200%`,
lock-matched deps hardlinked from `WORKTREES/cont-v9-sentinel`; the first round of each SHA includes a cold vitest-workers prepare, not counted in the test time):

| SHA | unmodified ×5 (test ms) | probe: spawn→first PTY byte | probe: spawn→`gateway connected` |
| --- | --- | --- | --- |
| bb847cd6 | PASS 3725, 2160, 2093, 2013, 2054 | 1544, 1488, 1487, 1509, 1477 ms | 1616, 1612, 1588, 1591, 1566 ms |
| 16d33a13 | PASS 3552, 2300, 2364, 2261, 2347 | 1782, 1765, 1733, 1766, 1729 ms | 1921, 1870, 1872, 1922, 1818 ms |

The probe is `local/connect-timing.patch` (eight test-only lines, applied uncommitted, reverted; both checkouts clean afterwards).
Boot (first byte) is ~93 % of the connect wait; the WebSocket connect plus init chain is ~0.1 s. With `OPENCLAW_OFFLINE=1` (bb847cd6)
the child is ~0.25 s *faster* than the base, the only measurable difference and in the favorable direction.

Reproducing the red locally, same quota:

| env | bb847cd6 | 16d33a13 |
| --- | --- | --- |
| `CI=true GITHUB_ACTIONS=true` | **RED 20297**, **RED 20268**, PASS 20083 ms | PASS 20329, **RED 20263**, **RED 20232** ms |
| `CI=true` alone | PASS 20741, PASS 20796 ms | — |
| `GITHUB_ACTIONS=true` alone | PASS 4382 ms | — |
| fresh `TMPDIR` per round, no CI env (cold caches) | PASS 1947–2123 ms (first byte 1461–1658 ms), with and without quota | — |

The red reproduces at the base: `shared`. The switch is `CI`, not the test runner's own CI mode (`GITHUB_ACTIONS` also satisfies
`isCiLikeEnv` but leaves the test fast).

Mechanism, from source and two straces (`strace -f -tt -e trace=network,process` over the whole `oc-focused` tree):

- `scripts/lib/test-runtime.mts`: `resolveTestRuntime()` returns `"node"` when `isCiEnvironment(env)` (`pinned-bun.mts:53`:
  `env.CI && env.CI !== "false"`), otherwise the pinned Bun fork when available. ronan's non-CI runs therefore use Bun; Mode-B
  pods and `CI=true` locally use Node.
- The test builds its child with `resolveRuntimeWorkerArgv(cli)` where `cli = resolveRuntimeWorkerUrl({ currentModuleUrl: import.meta.url, … })`
  — the test's own `import.meta.url` is a `src/` path, so the entry is `src/cli/tui-cli.ts` by **source URL**. Under Node that adds
  `--import <runtime-worker-loader>` (`src/infra/runtime-worker-loader.mjs` = `import "tsx"`), so the child transpiles the whole CLI
  import graph (CLI registration, config IO with plugin validation in remote mode, gateway client, …) with tsx/esbuild. tsx's cache
  lives under `os.tmpdir()`, and `scripts/lib/vitest-process.mts` gives every vitest invocation a fresh `TMPDIR` (`oc-vt-*`), so the
  graph is cold on a fresh pod and in each local `CI=true` run. Under Bun the child runs TypeScript natively.
- strace, `CI=true` (`local/variants/strace-ci-extract.txt`): child `execve(node --no-maglev --no-concurrent-sparkplug --import …/.artifacts/vitest-workers/run-eRbRkt/dist/infra/runtime-worker-loader.js --input-type=module --eval …)`
  at 13:37:26.31; tsx's esbuild helper spawned at +0.26 s and alive until the end; worker thread created at +3.5 s; then 16.56 s with
  **no network or process syscalls at all** — no TCP `connect()`, none of the `tmux display-message -p '#{client_termfeatures}'` /
  `fdfind --version` probes the TUI runs right before connecting — until the test's SIGTERM at +20.0 s. The child never finished
  importing the CLI graph.
- strace, no CI env (`strace-nonci-extract.txt`): child `execve(~/.cache/openclaw/bun/openclaw-v1.4.4-20261026-…/linux-arm64/bin/bun --no-install --input-type=module --eval …)`;
  terminal probe and `fdfind --version` at +2.27 s, `connect(127.0.0.1:6024)` at +2.34 s, exit at +2.66 s.
- Why only this test in the shard: it is the only remote-mode `registerTuiCli` boot by source URL from a fresh child. The harness
  fixtures boot through `tuiPtyRuntimeEntrypoints`/`startTuiFixture` with a backend (local mode, no plugin validation) and run
  back-to-back inside one vitest `TMPDIR`, so tsx's cache is warm for them (1.8–3.4 s on the pods); the local-mode tests use the
  built CLI (`OPENCLAW_TUI_PTY_USE_BUILT_CLI=1`, `openclaw.mjs`).
- Provenance: `src/tui/tui-console-pty.e2e.test.ts` is upstream's (`3db01a06ea`, #190163, 2026-11-01) and byte-identical at the
  upstream ratchet base `7e596ee0`; `tui-pty-test-support.ts` differs from that base only by #1598's five lines.

### (1) Same family as the earlier lane's round-4 flake?

No. Round-4 (`codeagent/tui-pty-exit-wait` @ `5f20b3a9`, `rounds/round-4.txt`) redded `tui-pty-harness.e2e.test.ts > reconciles
active, replacement, and terminal runs after reconnect history` with `expected completed synchronized frame`
(`tui-pty-terminal-evidence-test-support.ts:240`) at 42.5 s, a reconnect frame-synchronization wait inside the fake-backend fixture
(`pty-fixture://local`), after the TUI had rendered and connected, in a Bun child; the console test passed in that round at 2045 ms.
The new red is a different test (`tui-console-pty`), a different helper (`tui-pty-test-support.ts:411`), a different phase (the child
produced no output: the import/boot phase before the first frame), and a different runtime (Node + tsx). Both are timing budgets; they
share nothing else.

### (2) Could `OPENCLAW_OFFLINE=1` affect the gateway connection?

No. At `bb847cd6` (`git grep OPENCLAW_OFFLINE`, excluding `src/skills`) the variable has one product reader,
`src/agents/utils/tools-manager.ts:296` inside `ensureTool()`, which returns `undefined` instead of downloading fd/rg. `ensureTool` has one
product caller, `src/tui/tui.ts:675` `autocompleteReady = import(tools-manager).then(ensureTool("fd")).then(apply provider).catch(…)`:
fire-and-forget, consumed only by `stopCommandScopes` during shutdown (`tui.ts:1252`). The connect path —
`captureRuntimeConfigAsyncReader` → `GatewayChatClient.connect` (`resolveGatewayConnection`) → `sessionRestore.preview()` →
`tui.start()`/`client.start()` → `subscribeSessionEvents` → `refreshAgents` → restore → `refreshQuestions` → `refreshPendingPrompts`
→ `loadHistory` → `setConnectionStatus("gateway connected", 4000)` at `tui.ts:1506` — never awaits it, and nothing under
`src/tui`, `src/gateway-client` or `packages/gateway-client` reads `OPENCLAW_OFFLINE`. The flag strictly removes work.
Empirically the base and the fix are within 0.25 s locally (the fix slightly faster), and the red reproduces at the base under `CI=true`.
The other two readers are tests (`tools-manager.test.ts`, `state-migrations.caller-mode.storage.test.ts`).

### (3) Did the test pass at `16d33a13` in the three runs, and how did connect time compare?

47289609667: the console test **failed on exit, after connecting** (`timed out waiting for PTY exit`; the dumped frames end at
`gateway connected | idle`), total 18475 ms ⇒ connect ≈ 14.3 s (18475 − 4000 exit budget − ~0.2 s). 47370028508: passed, 20701 ms total
⇒ connect just under 20 s. 47524834524: passed, 19278 ms total ⇒ connect ≈ 18.8 s. 47564448405 (`bb847cd6`): connect > 20 s. Same
population, ±1.5 s around the budget; the base runs passed by 0.3–1.5 s and the candidate missed by 0.19 s.

## Validation and gaps

- Focused proof: 10 unmodified rounds (5 per SHA) PASS, 10 probe rounds PASS, 6 CI-env rounds (4 RED / 2 PASS), 5 cold-TMPDIR rounds
  PASS, variants and two straces; every command is in `lane-evidence/classify-1598-reds/local/*.sh`.
- `ci:` focused-only. No Mode-B dispatch, rerun or cancel (workorder rule).
- Gaps / uncertainties: (i) static row start times after `check-lint` are reconstructed from durations (±5 s); (ii) a direct strace
  attach to the CI-mode child from outside its tree captured nothing (`kernel.yama.ptrace_scope=1`), so the "transpiling" reading rests on
  the process tree (esbuild helper alive, no probes, no connect) and the runtime-selection source rather than on per-file opens;
  (iii) the local CI-env red sits at 20.0–20.8 s, so single rounds flip either way, as in Mode-B.
- Not changed: no product or test file is modified on this branch; the probe patch was applied and reverted in both checkouts
  (`git status --porcelain` empty before the evidence commit).

## What this means for #1598 (not implemented here)

- Static: add a `config/test-lines-allocations/<change>.txt` record of 138538 with the reason, or trim ≥33 test lines; the
  `database-worker` failure needs only a rerun on a wired runner or after emeric's wifi settles.
- The console red is not #1598's and not OFFLINE's. A separate test-infra follow-up could stop the console child from cold-importing
  the CLI graph by source URL under Node (route it through `tuiPtyRuntimeEntrypoints.cli` / the built CLI like
  `tui-pty-process-test-support.ts`, or warm the tsx cache before the shard), or raise its 20 s budget; owner: TUI PTY test support.
