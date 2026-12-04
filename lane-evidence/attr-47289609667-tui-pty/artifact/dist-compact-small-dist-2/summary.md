# openclaw-local-ci / compact-small-dist-2 - FAIL (karmaterminal/openclaw@16d33a13897316d4cb92949901f57079fbb988f3)

## Gates

- FAIL `test shard (compact-small-dist-2)` - 436s

## Tests

- passed: 92; failed: 6

## Failures (6) - deterministic; each must be understood, not accepted

- [test shard (compact-small-dist-2) / test] tui-pty src/tui/tui-console-pty.e2e.test.ts > keeps subsystem warnings off a remote terminal while retaining file logs and restoring console output
- [test shard (compact-small-dist-2) / test] tui-pty src/tui/tui-pty-local.e2e.test.ts > TUI PTY real backends > confirms and renders local shell output, then extinguishes descendants before TUI exit
- [test shard (compact-small-dist-2) / test] tui-pty src/tui/tui-pty-local.e2e.test.ts > TUI PTY real backends > reports a flooded local-shell control pipe and reclaims its command group
- [test shard (compact-small-dist-2) / test] tui-pty src/tui/tui-pty-local.e2e.test.ts > TUI PTY real backends > authenticates a manifest-discovered provider and resumes the unchanged local model (inline API key)
- [test shard (compact-small-dist-2) / test] tui-pty src/tui/tui-pty-local.e2e.test.ts > TUI PTY real backends > authenticates a manifest-discovered provider and resumes the unchanged local model (store-backed token)
- [test shard (compact-small-dist-2) / test] tui-pty src/tui/tui-session-identity-pty.e2e.test.ts > persists the selected session before returning from Ctrl+D exit with empty input

_full per-gate logs: `gate-*.log` in this artifact_
