/**
 * Behavior this build declares to deploy tooling, in `dist/build-info.json` (written by
 * scripts/write-build-info.ts) and in `openclaw --version --json`. A build whose list lacks a
 * capability, or that has no list, is treated as lacking it: ancestry never substitutes for it.
 */
export const DECLARED_BUILD_CAPABILITIES = [
  // Continuation (karmaterminal): the continue_work turn-start fence (RFC §5.4.2). A build
  // without it re-drives a fenced, undelivered wake; `openclaw continuations` drains them first.
  "continuation-turn-start-fence",
  // Sovereign prompts (karmaterminal #1001): this build carries the sovereignPrompts "enforce"
  // code. Routes this build has not converted still refuse with route_unconverted
  // (docs/cli/sovereign.md).
  "sovereign-prompts-enforce",
  // Sovereign prompts (karmaterminal #1732): "enforce" also admits runs on the built-in
  // OpenClaw runtime. A build without it refuses each of them.
  "sovereign-prompts-embedded",
] as const;
