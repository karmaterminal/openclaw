import { expect, it } from "vitest";
import { useContextEngineAttemptHarness } from "./attempt-context-engine.test-support.js";

// Continuation (karmaterminal): moved here from attempt.cwd-split.test.ts, which upstream retired
// (#198916). run.continuation-opts-forward.test.ts pins run -> attempt; this pins attempt -> tools.
const { hoisted, runAttempt } = useContextEngineAttemptHarness("agent:main:cron:job:run:attempt");

it("forwards explicit continuation-tool disablement into runtime tools", async () => {
  await runAttempt({
    attemptOverrides: {
      disableTools: false,
      disableContinuationTools: true,
    },
  });

  // Assert the forwarded options, not the call arity: the factory is invoked
  // with (options, skillReadResources), so a single-argument
  // `toHaveBeenCalledWith` never matches.
  expect(hoisted.createOpenClawCodingToolsMock.mock.calls[0]?.[0]).toMatchObject({
    disableContinuationTools: true,
  });
});
