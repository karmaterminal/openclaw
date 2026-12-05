# tui-pty-exit-wait — evidence index

Lane `codeagent/tui-pty-exit-wait`, base `16d33a13897316d4cb92949901f57079fbb988f3`. Source and local
focused proofs only; no Mode-B, no dispatch, no deploy. `../../output.md` is the lane report.

- `ci-reds.md` — the six Mode-B 47289609667 reds classified by state dir, the exit path in `tui.ts` /
  `tui-shutdown.ts` / `tools-manager.ts`, and the local reproduction timeline.
- `traces/console-fdfind-hidden-online.txt` — exit timeline at the base with `fdfind` hidden and real network:
  shutdown waits for `ensureTool(fd) install done`.
- `traces/console-fdfind-hidden-offline.txt` — same with `OPENCLAW_OFFLINE=1`: install skipped, exit in 0.19 s.
- `traces/trace-instrumentation.patch` — the temporary, uncommitted timestamps that produced the traces.
- `runs/red-targeted.txt` — the new harness case with only the helper default reverted: `timed out waiting
  for PTY exit` at `tui-pty-test-support.ts:387`, 7016 ms (the CI signature).
- `runs/green-targeted.txt` — the same two cases at the fix: 2713 ms and 380 ms.
- `runs/base-console-fdfind-hidden.txt`, `runs/head-console-fdfind-hidden.txt` — console test with `fdfind`
  hidden, base vs HEAD (both green here; HEAD no longer installs).
- `rounds/round-{1..5}.txt` — `oc-focused` on the three workorder files + the harness file at HEAD, CI env
  for the local file (`OPENCLAW_TUI_PTY_INCLUDE_LOCAL=1 OPENCLAW_TUI_PTY_USE_BUILT_CLI=1`, dist built).
- `rounds/revert-proof.txt` — `oc-focused --revert-proof 16d33a13 --revert src/tui/tui-pty-test-support.ts`.
- `runs/lint.txt`, `runs/tsgo-core-test-other.txt`, `runs/build.txt` — static gates and the dist build.

Hidden `fdfind`: `unshare -rm --propagation private bash -c 'mount --bind /dev/null /usr/bin/fdfind && exec ...'`
(ronan has `/usr/bin/fdfind`, the ARC image does not). Temp roots left in place:
`/tmp/tui-pty-exit-wait.baseline.zWp1Xa` (traces, raw logs, drivers), `/tmp/oc-focused.*` (oc-focused logs).
