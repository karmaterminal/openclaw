# Controls

All runs: ronan (aarch64, 20 threads, 121 GB), Node **v26.12.1** (nvm; `meta.txt` records `node=v26.12.1`),
umask 022, `NO_COLOR=1 FORCE_COLOR=0`, inside `systemd-run --user --scope -p CPUQuota=300% -p MemoryMax=32G`
(`meta.txt` records `cpu_quota=300000 100000`), CI env and group plan per `ci-inputs.md`, launched by
`tools/run-shard.sh` through the target's own `scripts/ci-run-node-test-shard.mts`. Composite tree:
detached worktree at `16d33a13897316d4cb92949901f57079fbb988f3`, deps copied from `WORKTREES/cont-v9-sentinel`
(lock `f180339c…`), dist from `VITEST=1 OPENCLAW_BUILD_PRIVATE_QA=0 pnpm build` (rc 0, 3m 58.6s,
`controls/build.composite-16d33a13.txt`). Upstream tree: detached worktree at
`7e596ee06d73f1f11fa12886d4c11f9507e66c86`, deps copied from `deps-sentinels/upstream-7e596ee0` (same lock), same
build (rc **1**: only `check-plugin-sdk-exports` failed its byte budget, 5,386,324 > 5,385,536 bytes, i.e. +788 B over
upstream's own ratchet on this host; every artifact phase completed; `controls/build.upstream-7e596ee0.txt`), then the
CI-path `scripts/prepare-vitest-runtime.mjs` rc 0 (`controls/prepare-runtime.upstream-7e596ee0.txt`). Each run's
`meta.txt` carries `/proc/loadavg` before and after; `host-note.txt` names the foreign load seen during round 4
(another lane's vitest workers and a uid-1001 driver).

## Focused: the three red files, ×5 per SHA, interleaved (leading SHA alternates per round)

Group include list: `tui-pty-local.e2e.test.ts`, `tui-console-pty.e2e.test.ts`, `tui-session-identity-pty.e2e.test.ts`
(composite has one extra Gateway-client collect case, hence 29 vs 28 tests).

| run                    | sha      | rc  | seconds | tests          | loadavg before  | loadavg after   | reds           |
| ---------------------- | -------- | --- | ------- | -------------- | --------------- | --------------- | -------------- |
| r1a-composite-16d33a13 | 16d33a13 | 0   | 277     | 29 passed (29) | 6.32 7.68 6.15  | 4.38 5.67 5.71  | none           |
| r1b-upstream-7e596ee0  | 7e596ee0 | 0   | 280     | 28 passed (28) | 4.27 5.63 5.70  | 3.25 4.58 5.27  | none           |
| r2a-upstream-7e596ee0  | 7e596ee0 | 0   | 279     | 28 passed (28) | 3.25 4.58 5.27  | 8.09 5.38 5.31  | none           |
| r2b-composite-16d33a13 | 16d33a13 | 0   | 289     | 29 passed (29) | 8.09 5.38 5.31  | 3.05 4.42 4.96  | none           |
| r3a-composite-16d33a13 | 16d33a13 | 1   | 295     | 1 failed       | 28 passed (29)  | 3.05 4.42 4.96  | 5.40 5.37 5.18 | keeps subsystem warnings off a remote terminal while retaining file logs and restoring console output; |
| r3b-upstream-7e596ee0  | 7e596ee0 | 0   | 276     | 28 passed (28) | 5.40 5.37 5.18  | 6.67 6.71 5.83  | none           |
| r4a-upstream-7e596ee0  | 7e596ee0 | 0   | 272     | 28 passed (28) | 6.67 6.71 5.83  | 12.50 9.72 7.26 | none           |
| r4b-composite-16d33a13 | 16d33a13 | 0   | 282     | 29 passed (29) | 12.50 9.72 7.26 | 3.51 6.62 6.69  | none           |
| r5a-composite-16d33a13 | 16d33a13 | 0   | 285     | 29 passed (29) | 3.51 6.62 6.69  | 3.92 5.45 6.18  | none           |
| r5b-upstream-7e596ee0  | 7e596ee0 | 0   | 283     | 28 passed (28) | 3.92 5.45 6.18  | 4.22 4.79 5.70  | none           |

**Six CI-red tests, every run green except one** — durations (ms), CI red run in the last column:

| test                                                                          | composite r1a/r2b/r3a/r4b/r5a               | upstream r1b/r2a/r3b/r4a/r5b          | CI 47289609667 (timed out at the 4 s exit wait) |
| ----------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------- | ----------------------------------------------- |
| local: confirms and renders local shell output…                               | 3294 / 3291 / 3292 / 3320 / 3093            | 2912 / 3172 / 3234 / 3210 / 3341      | × 8160                                          |
| local: reports a flooded local-shell control pipe…                            | 4337 / 4429 / 4511 / 4505 / 4476            | 4245 / 4025 / 4030 / 4224 / 4176      | × 9135                                          |
| local: authenticates … (inline API key)                                       | 6868 / 7121 / 6767 / 6658 / 6898            | 6464 / 6658 / 6718 / 6611 / 6706      | × 10139                                         |
| local: authenticates … (store-backed token)                                   | 6894 / 6652 / 6906 / 6692 / 6821            | 6575 / 6695 / 6709 / 6666 / 6494      | × 10300                                         |
| session-identity: persists the selected session before returning from Ctrl+D… | 1741 / 1749 / 1844 / 1786 / 1737            | 1742 / 1710 / 1640 / 1707 / 1740      | × 6805                                          |
| console-pty: keeps subsystem warnings off a remote terminal…                  | 20197 / 20466 / **× 20175** / 19618 / 20271 | 20695 / 18808 / 18303 / 18995 / 19791 | × 18475                                         |

Reading the CI durations against the green ones: each CI red is the green duration **plus ≈4 s**, i.e. the test
body ran at normal speed and then the TUI did not exit inside `LOCAL_EXIT_TIMEOUT_MS = 4_000` (or, for console-pty,
the test's own `exitTimeoutMs: 4_000`). Nothing in the bodies was slow.

**The one local red (r3a, composite)** is _not_ the CI signature: `timed out waiting for "gateway connected"`,
the console-pty test's 20 s startup wait (`run.waitForOutput("gateway connected", 20_000)`), raised at
`tui-pty-test-support.ts:406` (CI's six reds raise at `:387`, the exit wait). The same startup timeout is what the
fork-base Mode-B run 46491089202 (`151019db`) failed on, and the green durations above show why: this test spends
18.3–20.7 s before passing, so its 20 s startup budget is marginal on every host measured (upstream's file,
unchanged since #190163). It is byte-identical at both SHAs and went red once in 10 local runs (1/5 composite,
0/5 upstream), with loadavg 3.05 → 5.40 across the run — too few runs to attribute to either SHA, and no
relation to the fork delta.

## Whole shard: `compact-small-dist-2` replayed at both SHAs, both orders (group include list `null`, as CI)

| run                    | sha      | rc  | seconds | tests     | loadavg before | loadavg after  | reds           |
| ---------------------- | -------- | --- | ------- | --------- | -------------- | -------------- | -------------- |
| r1a-composite-16d33a13 | 16d33a13 | 0   | 442     | 98 passed | 1 skipped (99) | 5.03 4.92 5.73 | 3.57 5.19 5.77 | none |
| r1b-upstream-7e596ee0  | 7e596ee0 | 0   | 435     | 97 passed | 1 skipped (98) | 3.57 5.19 5.77 | 3.63 4.23 5.14 | none |
| r2a-upstream-7e596ee0  | 7e596ee0 | 0   | 414     | 97 passed | 1 skipped (98) | 3.63 4.23 5.14 | 2.30 3.03 4.27 | none |
| r2b-composite-16d33a13 | 16d33a13 | 0   | 434     | 98 passed | 1 skipped (99) | 2.30 3.03 4.27 | 2.75 2.73 3.69 | none |

Count match against CI (composite, run 47289609667): CI ran **12 files, 99 tests: 92 passed, 6 failed, 1 skipped**,
Vitest 381.34 s, gate 436 s. Local composite: 12 files, 99 tests: **98 passed, 0 failed, 1 skipped**, Vitest 337.05 s
/ 332.57 s, gate 442 s / 434 s. Local upstream `7e596ee0`: 12 files, 98 tests: 97 passed, 0 failed, 1 skipped (the
fork's one extra Gateway-client collect case accounts for 99 vs 98), Vitest 325.62 s / 319.41 s. The one skip is
the same `it.skipIf` paste case in `tui-reset-transition-pty` in every run. Order (composite first / upstream first)
changed nothing.

## Exit-frame capture (one test, PTY mirrored)

`tools/mirror-one.sh` ran `confirms and renders local shell output, then extinguishes descendants before TUI exit`
alone at each SHA with `OPENCLAW_TUI_PTY_MIRROR_PATH` (`controls/mirror/*/pty-mirror.raw.txt`): rc 0 at both.
In a passing run the TUI's last frame (`[local] exit 0` … `local ready | idle`) is followed by its terminal-restore
sequence: `ESC[0m ESC]8;;BEL ESC[?2026l ESC[1A ESC[1G ESC[?25l … ESC[<u … ESC[2B CR CR LF ESC[?25h ESC[?2004l`
(kitty keyboard pop, cursor show, bracketed paste off) and the process exits well inside the 4 s budget. CI's
six dumps end at the same last frame with nothing after it, but the Vitest error dump in the gate log keeps only
colour CSI codes (see `verdict.md` for the ESC-byte count), so whether the CI TUIs had begun their restore sequence
cannot be read from the artifact; the artifact proves only that no further _visible_ text was produced.
