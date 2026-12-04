# attr-47289609667-tui-pty — evidence lane (no product change)

Upstream control for Mode-B run 47289609667's `compact-small-dist-2` reds (gate `core-runtime-tui-pty`,
six `timed out waiting for PTY exit` failures). Dispatched by 🌿 frond-scribe for 🌊's hold
(12-04 13:23Z, msg 1578401271474290801).

- `artifact/` — the red run's own receipts (`openclaw-local-ci-batch-dist-batch-069-16d33a138973`):
  batch + shard summaries, routing receipt (both SHAs), the ANSI-stripped gate log, the six failure
  blocks with their PTY output tails, the per-test timings, the job's runner facts (Node 26.12.1 x64).
- `history/` — the same shard in earlier Mode-B runs and upstream's own CI around the base.
- `tools/` — the replay script (`run-shard.sh`), the bundle-plan printer and its output at both SHAs.
- `controls/` — every local control run: `meta.txt` (SHA, node, umask, cgroup quota, loadavg before/after),
  `shard.log` → `shard.txt` (raw runner output), `tests.txt` (result lines).
- `named-refs.md`, `ci-inputs.md`, `history.md`, `verdict.md` — the written record.
