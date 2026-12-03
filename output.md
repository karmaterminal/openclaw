# attr-47101179775-tooling: Mode-B 47101179775 reds on composite `abd870c5`, measured against upstream `7e596ee0`

Lane: `codeagent/attr-47101179775-tooling`. Read-only toward every shared ref. 15 files, 72 failing CI test names.
Evidence files live under `lane-evidence/attr-47101179775-tooling/` (CI extracts in `ci/`, every control log in `runs/`, the harness scripts beside them).

## Named refs

| category | ref | full SHA | local = tracking = server |
| --- | --- | --- | --- |
| product / base (red in CI, frozen) | `abd870c5` composite | `abd870c50122a64683c2ed2924db77a3bb0bd600` | object present locally; not touched |
| upstream base | `7e596ee0` | `7e596ee06d73f1f11fa12886d4c11f9507e66c86` | ancestor of `abd870c5` (merge-base) |
| fork reference (cont-v9 line) | `151019db` | `151019dbc95e8ee937afd07ba60759cd1ec2d14e` | ancestor of `abd870c5`; descendant of `7e596ee0` |
| this lane's branch | `codeagent/attr-47101179775-tooling` | see `git log` of this branch; pushed at every checkpoint | yes at each push |
| CI / workflow ref | Mode-B run 47101179775 (`openclaw-local-ci.yml`, karmaterminal/openclaw-bootstrap) | product SHA `abd870c50122a64683c2ed2924db77a3bb0bd600`; workflow SHA `844e500c3ea3abdaca913a2bbbbc49f84b496c8f` (`aggregate-summary.json`, verdict `failure`) | N/A (read-only evidence) |
| presentation ref | N/A | N/A | N/A |
| docs / proof ref | N/A | N/A | N/A |

CI evidence source: `/home/figs/scribe-archives/evidence-20261203-modeb-47101179775/` (job logs, `fresh-names.txt`) plus the run's
`openclaw-local-ci-aggregate-abd870c50122` artifact (downloaded via `gh api …/artifacts/15746503245/zip`, unzipped into the
lane scratch root) for the raw `gate-test-shard-*.log` files, which carry the `×` rows and the full assertion text.

## Inputs made to match CI before any control ran

| input | CI | local control | proof |
| --- | --- | --- | --- |
| Node | v26.12.1 (setup-node) | `~/.nvm/versions/node/v26.12.1/bin` first on PATH, `OPENCLAW_VITEST_RUNTIME=node` | in-test probe: `process.version=v26.12.1`, `process.versions.bun=null`, `execPath=…/v26.12.1/bin/node` at all three SHAs (`runs/probe-*.json`) |
| umask | 022 | `umask 022` in the runner | probe `umask=22` |
| color | none | `NO_COLOR=1 FORCE_COLOR=0` (oc-focused also unsets FORCE_COLOR) | probe `NO_COLOR=1`, `FORCE_COLOR=null` |
| workers | 1 per shard slice | `--maxWorkers=1` (oc-focused) | argv in every run log |
| CPU | pod | `systemd-run --user --scope -p CPUQuota=200%` around every run | `# cgroup=…scope` lines in run logs |
| deps | pnpm lock `15febdc4…` | hard-linked from `deps-sentinels/upstream-7e596ee0` (same lock sha256 at all three SHAs) | oc-focused `pnpm-lock.yaml sha256 … matches` |
| worktrees | fresh checkout | one fresh detached worktree per SHA under a 0700 mktemp root (`scratch-root.txt`), modes `g-w` stripped | `git status` clean |
| test bytes | — | every one of the 15 test files is byte-identical at `7e596ee0`, `151019db` and `abd870c5` (`git rev-parse <sha>:<file>`) | so no row can be "test changed" |

## Method per file

1. CI facts: failing names from `fresh-names.txt`, first error and `=== ENV` line from the shard's `gate-test-shard-*.log` / `ci-output.log`.
2. Baseline focused control at `abd870c5` and `7e596ee0` (`oc-focused`, planner-routed config, 1 worker), executed test count compared with the CI count.
3. One-input CI-env control at both SHAs where the baseline is green at both.
4. Class per the workorder: UPSTREAM-CARRIED, COMPOSITE (+ layer via `151019db`), CI-ENV, BATCH-ONLY, RED-RUN-BROKEN.

## Rows

(filled in as controls land; see "Results" below)

## Results

RESULTS_PLACEHOLDER

## Summary by class

SUMMARY_PLACEHOLDER
