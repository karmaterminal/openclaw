# attr-47289609667-ui: attribution of the two `ui/src/styles` reds in Mode-B run 47289609667

Lane `codeagent/attr-47289609667-ui`, read-only toward every shared ref. Dispatched by 🌿 frond-scribe for 🌊's GATES classification of composite `16d33a13`. Written 2026-12-04 on ronan.

## Verdict

| file | class | CI first error (identical in every run) | composite `16d33a13` local | upstream `7e596ee0` local | one CI input reproduces it |
| --- | --- | --- | --- | --- | --- |
| `ui/src/styles/background-invalidation.node.test.ts` | **CI-ENV** (no runnable Chromium on the ARC pod); **not new** | `AssertionError: Chromium is required for paint proof: expected false to be true // Object.is equality` at `ui/src/styles/style-fixture.test-support.ts:62` (`beforeAll`, suite-level `[ file ]` failure, its 1 test shown as ↓ skipped) | PASS 3/3 runs | PASS 3/3 runs | yes, at both SHAs: env override and mount namespace |
| `ui/src/styles/incognito-shade.browser.test.ts` | **CI-ENV** (same input); **not new** | same assertion, same hook (its 2 tests ↓ skipped) | PASS 3/3 runs | PASS 3/3 runs | yes, at both SHAs: env override and mount namespace |

Not COMPOSITE: `ui/` is byte-identical between the two refs (`git diff --stat 7e596ee0 16d33a13 -- ui/` prints nothing; both test blobs are the same objects at both refs, `e495c6888874…` and `2123aebaec41…`; `git log 7e596ee0..16d33a13 -- ui/src/styles` is empty). Not UPSTREAM-CARRIED in the local sense (green at both), not BATCH-ONLY (one input reproduces it deterministically).

### The premise of the workorder is false: these two files were red in every earlier run too

The workorder says the files "were not red in any earlier run (47101179775, 47053171679, or base run 46491089202)". The CI evidence says otherwise. In every one of those runs the same `compact-large-31` bundle, same sub-shard `core-runtime-media-ui-1`, printed the same two `FAIL … [ file ]` rows with the same `Chromium is required for paint proof` assertion, and the job's own `RESULTS SUMMARY` listed them under `## Failures (3)` next to `prompt-cache-keep-warm`:

| run | product SHA | workflow SHA | job (`compact-large-31`) | batch artifact | pod | node | the two files | `prompt-cache-keep-warm` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 46491089202 (base) | `151019dbc95e8ee937afd07ba60759cd1ec2d14e` | `785d343af3383fc5140e32700c73a2e22dc34c30` | 142104228170 | `local-batch-060` (15427039323) | `oc-8cpu-32gb`, x86_64, 16 cpus, 62 GB | v26.12.1 | FAIL ×2, same assertion | FAIL |
| 47053171679 | `abd870c50122a64683c2ed2924db77a3bb0bd600` | `99a2ca9b12eb64033813779abfde336b66c15607` | 144070379441 | `local-batch-064` (15711515464) | `oc-8cpu-32gb`, x86_64, 32 cpus, 187 GB | v26.12.1 | FAIL ×2, same assertion | FAIL |
| 47101179775 | `abd870c50122a64683c2ed2924db77a3bb0bd600` | `844e500c3ea3abdaca913a2bbbbc49f84b496c8f` | 144235638939 | `local-batch-065` (15733885404) | `oc-8cpu-32gb`, aarch64, 20 cpus, 121 GB | v26.12.1 | FAIL ×2, same assertion | FAIL |
| 47289609667 (this one) | `16d33a13897316d4cb92949901f57079fbb988f3` | `844e500c3ea3abdaca913a2bbbbc49f84b496c8f` | 144895049867 | `local-batch-065` (15822937939) | `oc-8cpu-32gb`, aarch64, 20 cpus, 121 GB | v26.12.1 | FAIL ×2, same assertion | FAIL |

Why the earlier failset did not show them: suite-level failures (a `beforeAll` throw) are counted in the shard's `summary.json` `failure_count` (3) but not in its `tests.failed` (1), and the run aggregate drops them. For 47101179775 the aggregate's `failed_details` has 120 entries and zero that name either file, and `aggregate-summary.md` does not mention them, while the shard's `summary.json` `.failures[]` lists both. This is the known `failed_details` gap (frond-scribe memory `modeb-aggregate-details-incomplete`); a per-shard `summary.json` union is the only complete source. Evidence: `lane-evidence/attr-47289609667-ui/ci/run-47101179775-aggregate-failed-details-check.json`, `…/run-*-compact-large-31-summary.json`, `…/run-*-job-*-compact-large-31.log` (search `RESULTS SUMMARY`).

Sibling in the same family: `ui/src/styles/session-row-tint.node.test.ts` is the third and last `required: true` paint fixture in `ui/src/styles`. It is routed into `hosted-batch-012` (`compact-large-25`, sub-shard `core-runtime-media-ui-2`) and is red with the identical assertion in all three earlier runs. In run 47289609667 that hosted job (144895050025) was still `in_progress` when this lane finished, so its row is not yet available.

## Mechanism

- `styleFixture(prefix, { required: true })` in `ui/src/styles/style-fixture.test-support.ts` resolves a Chromium binary with `resolvePlaywrightChromiumExecutablePath(chromium.executablePath())` from `ui/src/test-helpers/playwright-chromium.ts`: the `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` override if set; else Playwright's default (`playwright@1.64.1` from the lock, which wants `chromium-1248` under `~/.cache/ms-playwright`); else any other `chromium-*` revision in that browsers root; else the system candidates `/snap/bin/chromium`, `/usr/bin/chromium-browser`, `/usr/bin/chromium`, `/usr/bin/google-chrome`, `/usr/bin/google-chrome-stable`. `canRunPlaywrightChromium` = the file exists and `--version` exits 0.
- `required: true` turns "no runnable Chromium" into `beforeAll` → `expect(available, "Chromium is required for paint proof").toBe(true)` → suite failure. Non-required paint fixtures take `describe.skip` instead, which is why the same CI sub-shard shows the neighbours as ↓: `chat-responsive.browser.test.ts > chromium image alignment` is ↓ 3 / ✓ 0 in all four runs (159 ↓ rows in the sub-shard of 47289609667). Every run's pod, aarch64 and x86_64 alike, had no Chromium the resolver could run.
- The CI logs never print the candidate list, so the pod-side cause is inferred from the assertion plus the sibling skips. The same family was proven earlier: `ui/src/styles/*` "Chromium is required for paint proof" in run 44733879344 (2026-11-20) and `ui/src/test-helpers/new-session-page-opener.node.test.ts` in run 47101179775 (2026-12-03, lane attr-47101179775-product), both recorded in frond-scribe memory `modeb-arc-env-reds`.
- ronan has three runnable candidates, so a plain run is green here: `~/.cache/ms-playwright/chromium-1248/chrome-linux-arm64/chrome` ("Google Chrome for Testing 156.0.8078.4"), `/snap/bin/chromium`, `/usr/bin/chromium-browser`.

## Local controls

Setup, identical for both refs:

- composite: this worktree, `HEAD = 16d33a13897316d4cb92949901f57079fbb988f3`; deps hardlinked (`cp -al`, root + 207 nested `node_modules`) from `source/WORKTREES/cont-v9-sentinel` (HEAD `56ecbf6e43`, lock blob `f180339c…` = the composite's). The dispatch-time symlink to `source/openclaw/node_modules` was unlinked first: that install is stale (`playwright@1.60.0`, not the lock's 1.64.1).
- upstream: `git worktree add --detach /tmp/attr-47289609667-ui.gnRktc/wt-upstream 7e596ee06d73f1f11fa12886d4c11f9507e66c86`; deps hardlinked the same way from the realpath of `source/deps-sentinels/upstream-7e596ee0` (same lock blob). `ui/node_modules/playwright` resolves to 1.64.1 in both trees.
- inputs matched to CI: Node v26.12.1 (nvm) first on `PATH`; `NO_COLOR=1`; `FORCE_COLOR` unset and `umask 0022` by `oc-focused`; one worker (`--maxWorkers=1`, `oc-focused` refuses more); CPU `systemd-run --user --scope -p CPUQuota=200%`; no synthetic load. Routing from the repo planner: `test/vitest/vitest.ui.config.ts` with an include file holding exactly the two files.
- runtime proof from inside the run: `NODE_OPTIONS="--import file://…/runtime-probe.mjs"` prints `process.execPath`, `process.version` and `process.versions.bun` from every Node process. Every process of every run, including the Vitest worker (`scripts/lib/vitest-worker-bootstrap.mts` → `vitest/dist/workers/threads.js`), reports `execPath=/home/figs/.nvm/versions/node/v26.12.1/bin/node version=v26.12.1`. The worker's `process.versions.bun` reads `1.4.4` while the planner, `run-vitest.mjs` and `run-vitest-child.mts` processes read `none`; `execPath` and `process.version` are the runtime identity (a Bun-launched process reports the `bun` binary and Bun's own Node-compat version), so this is a value populated inside the worker, not a Bun runtime. Left as an observation; it does not bear on the verdict.

Results (`lane-evidence/attr-47289609667-ui/controls/<label>.log`, raw):

| label | ref | input changed | verdict | first error |
| --- | --- | --- | --- | --- |
| `composite-baseline-1..3` | 16d33a13 | none | PASS ×3 `[Test Files 2 passed (2); Tests 3 passed (3)]` | none |
| `upstream-baseline-1..3` | 7e596ee0 | none | PASS ×3 `[Test Files 2 passed (2); Tests 3 passed (3)]` | none |
| `composite-no-chromium-envoverride-1` | 16d33a13 | `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/nonexistent/ci-pod-has-no-chromium/chrome` | `Failed Suites 2`, `[Test Files 2 failed (2); Tests 3 skipped (3)]` (oc-focused prints this shape as RUN-BROKEN: a hook threw) | `AssertionError: Chromium is required for paint proof: expected false to be true // Object.is equality` at `style-fixture.test-support.ts:62`, both files |
| `upstream-no-chromium-envoverride-1` | 7e596ee0 | same | same | same |
| `composite-no-chromium-mountns-1` | 16d33a13 | no env override; inside `unshare --user --map-root-user --mount`: `/usr/bin/chromium-browser` bind-mounted from `/dev/null` (exists, not runnable), `/snap/bin` and `~/.cache/ms-playwright` bind-mounted from an empty dir, then `unshare --user --map-user=1000 --map-group=1000` (`ns-check: id=1000 chromium-browser=rc=126 snap-entries=0 ms-playwright-entries=0 override=unset`) | same shape as above | same assertion, both files, with the same ↓ rows as CI |
| `upstream-no-chromium-mountns-1` | 7e596ee0 | same | same | same |

The mount-namespace control is the faithful one: nothing the resolver can find is runnable, exactly the pod's state, and no product input is overridden. The env-override control is the cheap proxy the earlier lanes used; both agree.

## Named refs

| category | ref | full SHA | local / tracking / server |
| --- | --- | --- | --- |
| product (red in CI) | `codeagent/cont-composite` = run target | `16d33a13897316d4cb92949901f57079fbb988f3` | local worktree HEAD = server `refs/heads/codeagent/cont-composite` (not touched) |
| upstream base | `7e596ee06d73f1f11fa12886d4c11f9507e66c86` | `7e596ee06d73f1f11fa12886d4c11f9507e66c86` | detached control worktree; `7e596ee0` is an ancestor of `151019db` (base run product) |
| lane safe branch | `codeagent/attr-47289609667-ui` | published unchanged at `16d33a13897316d4cb92949901f57079fbb988f3` before any evidence (local = tracking = server at that point); evidence commits follow on top, their SHAs are in the COMPLETE message and `git log` | see left |
| CI / workflow | `openclaw-local-ci.yml`, run 47289609667 `headSha` | `844e500c3ea3abdaca913a2bbbbc49f84b496c8f` (branch `ronan/modeb-pin-844e500c`) | server only (read) |
| CI evidence | job 144895049867 log; artifact 15822937939 `openclaw-local-ci-batch-local-batch-065-16d33a138973`; routing artifact 15819348611 | N/A | downloaded via `gh api …/artifacts/<id>/zip` (`gh run download --dir` refuses with "would result in path traversal") |
| presentation | N/A | N/A | N/A |
| docs / proof | N/A | N/A | N/A |

The run 47289609667 aggregate did not exist yet when this lane finished (run `status: queued`, the hosted ui job still `in_progress`); the shard's own `summary.json` and the job log are the CI evidence used.

## CI path used

`ci: focused-only`. This is a read-only attribution lane; it dispatched no Mode-B and ran no monolithic suite. Broad acceptance of `16d33a13` stays with 🌊's run 47289609667.

## Gaps and honesty

- The pod's process environment is not captured by CI, so "no runnable Chromium on the pod" is a reproduction that matches CI's exact assertion and its sibling skips, not a direct observation of the pod. The runner image was last inspected directly on 2026-11-09 (frond-scribe memory `modeb-arc-env-reds`); nothing in these four runs' logs shows a Chromium install step or an `ms-playwright` cache.
- CI's sub-shard ran with 4 workers; the controls use 1. A `beforeAll` environment probe does not depend on the worker count.
- The worker's `process.versions.bun = 1.4.4` reading is left unexplained (see above); `execPath`/`process.version` settle the Node-vs-Bun question.
- `prompt-cache-keep-warm.test.ts` was skipped on instruction (already CI-ENV, cgroup `memory.max`); its row is red in all four runs too, visible in the same job summaries.

## Exact commands

```bash
# CI side
GH_CONFIG_DIR=~/.config/gh-scribe gh api "repos/karmaterminal/openclaw-bootstrap/actions/runs/47289609667/jobs?per_page=100" --paginate \
  --jq '.jobs[] | select(.name|test("compact-large-31")) | "\(.id) \(.name) \(.conclusion) \(.runner_name)"'
GH_CONFIG_DIR=~/.config/gh-scribe gh api repos/karmaterminal/openclaw-bootstrap/actions/jobs/144895049867/logs > job.log
GH_CONFIG_DIR=~/.config/gh-scribe gh api repos/karmaterminal/openclaw-bootstrap/actions/artifacts/15822937939/zip > batch-065.zip && python3 -I -m zipfile -e batch-065.zip batch-065/
# prior runs: jobs 144235638939 / 144070379441 / 142104228170, artifacts 15733885404 / 15711515464 / 15427039323 (compact-large-31),
# 15726380676 / 15699730281 / 15421470837 (hosted-batch-012), 15746503245 (47101179775 aggregate), routing plans 15819348611 / 15714463646 / 15693816010 / 15411842714

# refs
git diff --stat 7e596ee06d73f1f11fa12886d4c11f9507e66c86 16d33a13897316d4cb92949901f57079fbb988f3 -- ui/     # empty
git log --oneline 7e596ee06d73f1f11fa12886d4c11f9507e66c86..16d33a13897316d4cb92949901f57079fbb988f3 -- ui/src/styles   # empty

# local controls (scripts in lane-evidence/attr-47289609667-ui/tools/)
EV=/tmp/attr-47289609667-ui.gnRktc
git worktree add --detach "$EV/wt-upstream" 7e596ee06d73f1f11fa12886d4c11f9507e66c86
"$EV/link-deps.sh" <worktree> <lock-identical sentinel>            # cp -al root + nested node_modules
"$EV/run-control.sh" <label> <worktree> [ENV=VAL]                  # systemd-run CPUQuota=200% + Node 26.12.1 + NO_COLOR + probe + oc-focused (1 worker, umask 0022)
"$EV/run-control-ns.sh" <label> <worktree>                         # same, inside the browsers-hidden user+mount namespace
# oc-focused expands to:
#   node scripts/run-vitest.mjs run --config test/vitest/vitest.ui.config.ts --maxWorkers=1 \
#     ui/src/styles/background-invalidation.node.test.ts ui/src/styles/incognito-shade.browser.test.ts
```

Scratch kept in place: `/tmp/attr-47289609667-ui.gnRktc/` (CI downloads, routing plans, prior-run artifacts, `wt-upstream`, `runs/`, scripts) and the `oc-focused.*` run dirs under `/tmp`.
