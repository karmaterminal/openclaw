# classify-1598-reds — evidence index

Lane `codeagent/classify-1598-reds`, product `bb847cd6e3493846440f4a73165bba8a29ffe39d` (#1598 candidate head), base
`16d33a13897316d4cb92949901f57079fbb988f3`. Logs, source and local focused runs only; no dispatch, rerun, cancel or merge.
`../../output.md` is the lane report. Raw temp roots left in place on ronan: `/tmp/classify-1598-reds.ZjEuJr`
(artifacts, full strace logs, round logs), `/tmp/classify-1598-base-16d33a13.JSiyVE` (detached base worktree).

- `mode-b/47564448405/` — the run under classification (workflow `e7de7876c29ba83a2b55ef9b5ccfdf87bef132e1`):
  `aggregate-summary.{md,json}`, shard `summary.json`/`result.json`/`openclaw-tmp-root.json`, the ANSI-stripped
  `gate-test-shard-compact-small-dist-2.log`, `jobs.tsv`, and the static job's `static-summary.md`,
  `static-checks.json`, `static-check-checks-baseline-ratchets.log` (both failing ratchets), `static-runner.txt`.
- `mode-b/47289609667/`, `mode-b/47370028508/`, `mode-b/47524834524/` — the three `16d33a13` runs: shard gate logs,
  `summary.json`, `jobs.tsv`; `47524834524/static-check-checks-baseline-ratchets.log` shows test-lines OK at `+138879`.
- `emeric-wifi-journal.txt` — read-only route/wifi/journal extract from emeric (UTC) around the static job.
- `local/bb847cd6/`, `local/16d33a13/` — five unmodified `oc-focused` rounds per SHA (200% CPU quota, one worker).
- `local/bb847cd6-timing/`, `local/16d33a13-timing/` — the same with `connect-timing.patch` (test-only probe:
  spawn → first PTY byte → "gateway connected"), applied uncommitted and reverted.
- `local/bb847cd6-ci-env/`, `local/16d33a13-ci-env/` — `CI=true GITHUB_ACTIONS=true` rounds: the red reproduces at both SHAs.
- `local/bb847cd6-cold-tmpdir/` — fresh `TMPDIR` per round, with and without the quota (cold cache alone does nothing).
- `local/variants/` — `ci-only`, `gha-only`, `strace-ci-extract.txt` (Node child: no connect in 20 s),
  `strace-nonci-extract.txt` (Bun child: connect at +2.3 s), `attach-ci.txt`.
- `local/*.sh`, `local/connect-timing.patch` — the exact drivers and the probe patch.
