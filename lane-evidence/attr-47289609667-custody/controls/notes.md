# Control notes

- `abd870c5-spawn-acceptance run5`: VERDICT RUN-BROKEN, `Tests 22 passed (22)`, suite-level `TestTeardownError: agent database
  custody failed` → `AggregateError: Agent database close failed` → `Retired agent cleanup cannot adopt a replacement shared
  database` (`src/state/openclaw-agent-execution-cleanup.ts:50`) raised by the non-isolated runner's per-file
  `closeOpenClawAgentDatabasesAsync` (`test/non-isolated-runner.ts:666`). All 22 cases passed; this is a teardown fault of a
  different class from the three CI reds (test assertions) and did not occur in the CI run. Counted as neither PASS nor the
  custody signature; listed separately in output.md.
