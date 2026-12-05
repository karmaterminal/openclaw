# Mode-B 47289609667, shard `compact-small-dist-2`: the six PTY exit reds

Source artifact: `codeagent/attr-47289609667-tui-pty` @ `c3a609b2`,
`lane-evidence/attr-47289609667-tui-pty/artifact/dist-compact-small-dist-2/` (gate log, failure blocks,
test timings). Product SHA `16d33a13897316d4cb92949901f57079fbb988f3`, workflow SHA
`844e500c3ea3abdaca913a2bbbbc49f84b496c8f`, runner `oc-8cpu-32gb-dx6fd-runner-gvtjd`.

## What every red has in common

Every red raised `Error: timed out waiting for PTY exit` from `src/tui/tui-pty-test-support.ts:387`
(`waitForExit` → `waitFor` tick at `:224`) exactly `exitTimeoutMs = 4_000` after the test wrote `/exit\r`,
`\u0004` or sent SIGTERM. The dumped output stops at the TUI's last normal frame; the console red never
shows `RESTORED_SUBSYSTEM_WARNING`, which the `--eval` script prints only after `runTui` returns, so the
child was still inside `beginTuiShutdown` when the budget expired.

`src/tui/tui.ts` `requestExit` → `beginTuiShutdown({ stopCommandScopes, stopClient, stopTui, ... })`
(`src/tui/tui-shutdown.ts`) runs `stopCommandScopes` and `stopClient` first and `stopTui` (terminal
restore) only after they settle. `stopCommandScopes` is
`Promise.allSettled([localShell.shutdown(), localCli.shutdown(), sessionMemoryClosed, authChildClosed,
authCompletion, autocompleteReady])`, and `autocompleteReady` is
`import("../agents/utils/tools-manager.js").then(({ ensureTool }) => ensureTool("fd"))` started at TUI
startup (upstream #168587 added it to the awaited set so shutdown "finishes owned work").

`ensureTool("fd")` (`src/agents/utils/tools-manager.ts`): `getBinDir()` = `<agent dir>/bin` =
`<OPENCLAW_STATE_DIR>/agents/main/agent/bin` for a default config; if no `fd` is there and neither `fd`
nor `fdfind` answers `--version` on PATH, and `OPENCLAW_OFFLINE` is unset, it downloads fd from GitHub
(`api.github.com/repos/sharkdp/fd/releases/latest`, `NETWORK_TIMEOUT_MS = 10_000`, then the release asset,
`DOWNLOAD_TIMEOUT_MS = 120_000`, then extraction, `60_000`) under a `.lock` sidecar.

The ARC runner image (`openclaw-bootstrap` `deploy/arc-runner/Dockerfile`, `ghcr.io/karmaterminal/
openclaw-ci-runner:2026-11-10-1`) installs `ripgrep` but no `fd`/`fd-find`; the same Dockerfile records
flaky pod egress ("Pod DNS can lose a lookup's A record ... AAAA addresses the pod cannot route").

## Explicit exit waits in the shard, by state dir

"fresh" = the test gives the child its own `OPENCLAW_STATE_DIR` (empty agent bin dir → install attempted);
"shared" = `startTuiFixture` default, the shard's `<root>/home/.openclaw` (fd cached after the first install).

| cumulative s | test                                               | exit assertion                                     | state dir | `OPENCLAW_OFFLINE` | CI             |
| ------------ | -------------------------------------------------- | -------------------------------------------------- | --------- | ------------------ | -------------- |
| 9.8          | local: `chat` alias `/exit`                        | explicit                                           | fresh     | no                 | ✓ 6930 ms      |
| 16.4         | local: `terminal` alias `/exit`                    | explicit                                           | fresh     | no                 | ✓ 6593 ms      |
| 17.1         | local: rejects Gateway options                     | explicit, exit 1 before `runTui` (no `ensureTool`) | n/a       | no                 | ✓ 736 ms       |
| 20.8         | local: usage costs                                 | none (`dispose`)                                   | fresh     | no                 | ✓              |
| 26.0         | local: session history `/exit`                     | explicit                                           | fresh     | no                 | ✓ 5232 ms      |
| 34.2         | local: shell `/exit`                               | explicit                                           | fresh     | no                 | **× 8160 ms**  |
| 43.3         | local: flooded control pipe `/exit`                | explicit                                           | fresh     | no                 | **× 9135 ms**  |
| 53.5         | local: auth inline, SIGTERM                        | explicit                                           | fresh     | no                 | **× 10139 ms** |
| 63.8         | local: auth store, SIGTERM                         | explicit                                           | fresh     | no                 | **× 10300 ms** |
| 70–85        | local: shared Gateway ×5                           | none (`dispose`)                                   | fresh     | no                 | ✓              |
| 85–192       | harness ×44 (incl. Ctrl+D ×2, `/exit` ×1 explicit) | explicit ×3                                        | shared    | no                 | ✓              |
| 198–265      | identity ×13                                       | none (`dispose`)                                   | fresh     | no                 | ✓              |
| 271.7        | identity: Ctrl+D persists session                  | explicit                                           | fresh     | no                 | **× 6805 ms**  |
| 273.5        | reset-transition: pasted `/exit`                   | explicit                                           | fresh     | **yes** (per-test) | ✓ 1778 ms      |
| 276.8        | reset-transition: typed suffix                     | explicit (8 s)                                     | shared    | no                 | ✓              |
| 278–294      | picker-cancel ×9                                   | explicit                                           | shared    | no                 | ✓              |
| 312.3        | console `/exit`                                    | explicit                                           | fresh     | no                 | **× 18475 ms** |
| 314–318      | program-status ×3                                  | explicit                                           | shared    | no                 | ✓              |
| 320–324      | auth-child ×3                                      | explicit ×1                                        | shared    | no                 | ✓              |
| 325–330      | hyperlinks ×3                                      | explicit                                           | shared    | no                 | ✓              |
| 331–337      | task-suggestions, text-wrap, error                 | none                                               | shared    | no                 | ✓              |

All six reds are fresh-state explicit exits without `OPENCLAW_OFFLINE`. Every shared-state explicit exit
passed, and the one fresh-state explicit exit that already set `OPENCLAW_OFFLINE=1` (reset-transition,
upstream's own file) passed. Three fresh-state explicit exits passed (chat, terminal, history): their
installs finished inside lifetime + 4 s. The pod's network state during the run is not recorded; the
per-test variance is consistent with the Dockerfile's egress notes but is not proven here.

## Local reproduction (ronan, Node v26.12.1, `fdfind` hidden with a user mount namespace)

`traces/console-fdfind-hidden-online.txt` (instrumentation: `traces/trace-instrumentation.patch`,
uncommitted, reverted): `ensureTool(fd) install start` at TUI startup; `/exit` at +0.18 s;
`requestExit` and `shutdown begin` at +0.20 s; `ensureTool(fd) install done` at +0.70 s and only then
`command scopes and client settled` (+0.704), `tui stopped` (+0.80), `harness onExit` (+0.90). The exit
waited ≈0.5 s for a GitHub download on a fast network; the same wait on the pod is the network's.
`traces/console-fdfind-hidden-offline.txt`: with `OPENCLAW_OFFLINE=1` the install is skipped at +0.005 s
and `onExit` follows `requestExit` by 0.19 s.
