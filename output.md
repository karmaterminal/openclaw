# attr-47289609667-tui-pty — output

Lane `codeagent/attr-47289609667-tui-pty`. **Evidence only**: no product change, no PR, no Mode-B dispatch, no deploy.
Files: `output.md` + `lane-evidence/attr-47289609667-tui-pty/**` (README there indexes everything).

## What changed
Nothing in the product. Added: the red run's artifact extracts, the exact CI inputs, the shard's Mode-B history,
upstream CI coverage receipts, the replay tooling, 16 raw control runs, and the verdict.

## Verdict (full text: `lane-evidence/attr-47289609667-tui-pty/verdict.md`)
- `tui-pty-local.e2e.test.ts` (4 reds): **BATCH-ONLY, NOT cleared** — green 8/8 at `16d33a13` and 8/8 at `7e596ee0`
  under CI inputs; the fork delta does not reach the red bodies; not FORK-LAYER.
- `tui-console-pty.e2e.test.ts`: CI exit red **BATCH-ONLY, NOT cleared**; plus an **UPSTREAM-CARRIED** latent
  startup-budget flake (18.3–20.7 s against 20 s; red 1/7 locally at the composite, red at fork base in Mode-B 46491089202).
- `tui-session-identity-pty.e2e.test.ts`: **BATCH-ONLY, NOT cleared** — green 7/7 at both SHAs.

Error tail (all six CI reds): `Error: timed out waiting for PTY exit` at `src/tui/tui-pty-test-support.ts:387`, raised
4 s after the TUI's last frame (`[local] exit 0 … local ready | idle`, the auth prompt, `gateway connected | idle`,
`session agent:main:mode-target`); each red duration = local green duration + ≈4 s.

## Validation (focused proofs; CI path = none dispatched)
- **ci: focused-only** — this lane dispatched no Mode-B and no Gate 3g; its acceptance path is the local control
  replay of CI's own shard command. The red run it studies: Mode-B run `47289609667`, product SHA
  `16d33a13897316d4cb92949901f57079fbb988f3`, workflow SHA `844e500c3ea3abdaca913a2bbbbc49f84b496c8f`.
- Runtime proof: Node **v26.12.1** (`controls/*/*/meta.txt: node=v26.12.1`; CI job log `Acquiring 26.12.1 - x64`),
  umask 022, `NO_COLOR=1 FORCE_COLOR=0`, `systemd-run --user --scope -p CPUQuota=300% -p MemoryMax=32G`
  (`cpu_quota=300000 100000`), the target's `scripts/ci-run-node-test-shard.mts` with the compact group
  `{OPENCLAW_TUI_PTY_INCLUDE_LOCAL=1, OPENCLAW_TUI_PTY_USE_BUILT_CLI=1, OPENCLAW_VITEST_MAX_WORKERS=2}` and the
  run-batch/runner env (`ci-inputs.md`). Deps: physical copies of `cont-v9-sentinel` / `deps-sentinels/upstream-7e596ee0`
  (`pnpm-lock.yaml` blob `f180339c…` at both); dist from `VITEST=1 pnpm build` (composite rc 0; upstream rc 1 only
  on the plugin-SDK d.ts byte budget, +788 B over on this host, artifacts complete, `prepare-vitest-runtime` rc 0).
- Focused controls (3 files, interleaved, leading SHA alternating), `controls/focused/table.md`:

| run | SHA | result | loadavg before → after |
| --- | --- | --- | --- |
| r1a | 16d33a13 | 29/29 | 6.32 → 4.38 |
| r1b | 7e596ee0 | 28/28 | 4.27 → 3.25 |
| r2a | 7e596ee0 | 28/28 | 3.25 → 8.09 |
| r2b | 16d33a13 | 29/29 | 8.09 → 3.05 |
| r3a | 16d33a13 | 28/29 (console-pty **startup** 20 s wait, not the exit wait) | 3.05 → 5.40 |
| r3b | 7e596ee0 | 28/28 | 5.40 → 6.67 |
| r4a | 7e596ee0 | 28/28 | 6.67 → 12.50 (foreign load: another lane's vitest + a uid-1001 driver, `host-note.txt`) |
| r4b | 16d33a13 | 29/29 | 12.50 → 3.51 |
| r5a | 16d33a13 | 29/29 | 3.51 → 3.92 |
| r5b | 7e596ee0 | 28/28 | 3.92 → 4.22 |

- Whole-shard replays (`controls/shard/table.md`), count-matched to CI's 12 files / 99 tests / 1 skip:
  composite-first order: `16d33a13` 98 pass + 1 skip (99), 442 s; `7e596ee0` 97 + 1 (98), 435 s;
  upstream-first order: `7e596ee0` 97 + 1 (98), 414 s; `16d33a13` 98 + 1 (99), 434 s. CI: 92 pass / 6 fail / 1 skip, 436 s.
- Exit-frame capture (`controls/mirror/`): the shell test alone, PTY mirrored, rc 0 at both SHAs; a passing exit ends
  with the TUI's terminal-restore sequence after the same last frame CI's dumps stop at.
- Upstream CI side (`upstream-ci-control.md`): upstream never runs `core-runtime-tui-pty` in its hourly main
  validation, PR tier or full-release-validation (84 + 94 node bundle logs scanned); its `build-artifacts` job runs one
  case (`launches openclaw chat as local mode through a real PTY`) with the same env — green at `d2e80ad2`, `66f0126c`,
  `f18e1665`. The push CI for `7e596ee0` itself was cancelled.

## Uncertainties
- Not reproduced ⇒ not cleared. The only way to convict or clear the batch is a same-pod rerun (not in scope).
- Host differences named but unproven: x64 hybrid i9-14900KS pod with a cgroup *share* vs aarch64 with a hard
  quota; `/tmp/openclaw` as the pod's resolved temp root.
- The console-pty startup budget is marginal everywhere (18.3–20.7 s vs 20 s); upstream owns that file.

## Exact commands
See `lane-evidence/attr-47289609667-tui-pty/tools/` (`run-shard.sh`, `controls.sh`, `mirror-one.sh`,
`print-bundle-plan.mjs`, `tabulate.sh`) and `ci-inputs.md`. Temp roots left in place: `/tmp/attr-47289609667-artifact.PqxcxR`
(artifact + upstream job logs), `/tmp/attr-47289609667-ctrl.0KPNkw` (control worktrees, builds, raw runs), `/tmp/oc*/.oc-ci-tmp/s*`
(per-run runtime roots).
