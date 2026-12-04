# Verdict

## Per file

| file                                                                                                      | CI red (run 47289609667)                                                                               | fork-modified?                                                                                                                                                            | controls (CI inputs, Node 26.12.1, both SHAs)                                                                                                                       | classification                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/tui/tui-pty-local.e2e.test.ts` (4 tests: local shell, flooded control pipe, auth inline, auth store) | all four `timed out waiting for PTY exit` (`tui-pty-test-support.ts:387`, 4 s `LOCAL_EXIT_TIMEOUT_MS`) | yes (fork `1ef417495b` line-cap refactor + Gateway-collect case), but **none of the four red bodies is in a changed hunk**; the moved mock-server code is byte-equivalent | green **8/8 at 16d33a13** (5 focused + 2 whole-shard + 1 mirror) and **8/8 at 7e596ee0** (upstream's own file); every CI red duration = local green duration + ≈4 s | **BATCH-ONLY (green everywhere; NOT cleared).** Not FORK-LAYER: upstream's version of the file with upstream's product tree shows the same green under the same inputs, and the fork delta does not reach the red tests. No CI-ENV difference proven (candidates below).                                  |
| `src/tui/tui-console-pty.e2e.test.ts`                                                                     | `timed out waiting for PTY exit` after `/exit` (`exitTimeoutMs: 4_000`) at 18.5 s                      | no, byte-identical to `7e596ee0` (last upstream change #190163)                                                                                                           | green 6/7 at 16d33a13, 7/7 at 7e596ee0; the one local red (r3a) is the **20 s startup wait** (`:406`), not the exit wait                                            | CI exit red: **BATCH-ONLY (NOT cleared)**. Separately, the file carries an **UPSTREAM-CARRIED latent flake**: it takes 18.3–20.7 s to reach `gateway connected` against a 20 s budget on every host measured, red once here and red with the same signature at fork base `151019db` (Mode-B 46491089202). |
| `src/tui/tui-session-identity-pty.e2e.test.ts` (Ctrl+D persists-session case)                             | `timed out waiting for PTY exit` at 6.8 s                                                              | no, byte-identical                                                                                                                                                        | green 7/7 at both SHAs                                                                                                                                              | **BATCH-ONLY (NOT cleared).**                                                                                                                                                                                                                                                                             |

Fork-layer question (🌊): the fork touches one of the three files, and that file's four red tests are green 8/8 with
the fork's version and 8/8 with upstream's version under the same runner, plan, env and Node. The composite's
whole-shard replay is count-matched to CI (99 tests, 1 skip) and fully green twice, in both orders. **Nothing in
these controls points at the fork layer**; equally, nothing here clears the batch, because the CI signature was
not reproduced anywhere.

## What the CI signature is (from the artifact alone)

- Six diverse exits in one shard run did not terminate within 4 s of the TUI's final frame: `/exit` after local
  shell commands (×2), SIGTERM with an auth wizard child open (×2), `/exit` in a `--eval` script with a subsystem
  logger, Ctrl+D in the fixture harness. Five earlier real-CLI exits in the same run (`chat`/`terminal` alias
  `/exit`, usage costs, session history, Gateway-options rejection) and every later harness exit
  (`native-exit … exitCode 0`) were fine.
- Test bodies ran at normal speed (each red duration ≈ green duration + 4 s), the host loadavg was 5.2–5.5 on 32
  threads, PSI cpu/memory 0.00. This is not a slow-host signature; it is "the process stayed alive after shutdown
  began (or `/exit` was not acted on)". The Vitest dump keeps only colour CSI (42 ESC bytes, all `…m`, in the
  shell block; the passing mirror has 425 ESC bytes including the restore sequence), so the artifact cannot say
  whether the restore sequence had started.
- First observation of this signature in Mode-B: at `abd870c5` the shard never ran (pretest build failed), at
  `92e27f80` corepack failed, at `151019db` the only red was console-pty's startup budget.

## CI-ENV candidates named, none proven

1. Worker: ARC pod on an Intel i9-14900KS (hybrid P/E cores), X64, 8-CPU request via cgroup `cpu.weight 313`
   (a share, not a quota), 32 GiB `memory.max`; controls ran on aarch64 under a hard 300 % quota. The bootstrap
   runner already carries a P-core-pin fallback for hybrid hosts (crash path only).
2. `OPENCLAW_TMP_DIR` override `not-honored` in the pod (`openclaw-tmp-root.json`: resolved `/tmp/openclaw`);
   the product code deciding that is identical at both SHAs, so the controls resolved the same way — a shared
   pod `/tmp/openclaw` is a difference in _where_, not in code.
3. `OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS`, heap, workers, runtime policy: identical in the controls.

## What would clear or convict

- A Mode-B rerun of this shard at `16d33a13` (not dispatched: out of scope) — same pod class, same inputs.
- If it reds again, the test-support `waitForExit` message would need the raw (non-colour) PTY bytes kept, or a
  `ps`/`/proc` snapshot of the TUI's children at timeout, to tell "shutdown started and hung" from "`/exit` never
  acted on". Both are test-support changes, outside this lane.
