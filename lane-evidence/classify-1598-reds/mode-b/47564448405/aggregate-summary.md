# openclaw-local-ci - FAILURE

- target: `karmaterminal/openclaw@bb847cd6e3493846440f4a73165bba8a29ffe39d`
- commit: `bb847cd6e3493846440f4a73165bba8a29ffe39d`
- Mode-B workflow: `karmaterminal/openclaw-bootstrap@e7de7876c29ba83a2b55ef9b5ccfdf87bef132e1`
- **subset: 1 of 129 shards (compact-small-dist-2)**: an only_shards run, never a full-coverage result
- shards planned: `180` (routed: `1`)
- routed jobs: hosted `0` / self-hosted `0` / self-hosted-dist `1`
- receipt validation: `true` (1 / 1 routed jobs)
- hosted lane worker pools (from receipts): `(none)`
- routing ruleset digest: `sha256:22f198a74208f77ceb08368ce400bc195be74dec5e7e968f03567247025fb37a`
- planner digest: `sha256:e1589922229ec157ce61f81d2cecea733cabb487de2a39277fffba2b3114399c`
- artifacts with summaries: `2`
- routed shards with a summary: `1` / `1` routed; missing: `0`
- run: https://github.com/karmaterminal/openclaw-bootstrap/actions/runs/47564448405

## Job results

## Static-failure test fanout override

- aggregate verdict remains failed when static gates fail
- audit reason: focused dist-2 check of openclaw#1598 (🌊 GO 1578866120482496666)
- PASS `preflight`: success
- PASS `custom-command`: skipped
- FAIL `static-gates`: failure
- PASS `routing-eligibility`: success
- PASS `test-shard-hosted`: skipped
- PASS `test-shard-hosted-early`: skipped
- PASS `test-shard-hosted-arc`: skipped
- PASS `test-shard-hosted-arc-early`: skipped
- PASS `test-shard-local`: skipped
- PASS `test-shard-local-early`: skipped
- PASS `test-shard-local-dist`: skipped
- PASS `test-shard-arc`: skipped
- PASS `test-shard-arc-early`: skipped
- FAIL `test-shard-arc-dist`: failure

## Routing lane guards (1) - aggregate FAILS

- lane self-hosted-dist variant test-shard-arc-dist finished failure, not success

## Full-suite tally

- passed: 99
- failed: 1
- missing shards: 0
- load-flakes greened: 0

## Deterministic failures (1)

- [compact-small-dist-2 / test] tui-pty src/tui/tui-console-pty.e2e.test.ts > keeps subsystem warnings off a remote terminal while retaining file logs and restoring console output
