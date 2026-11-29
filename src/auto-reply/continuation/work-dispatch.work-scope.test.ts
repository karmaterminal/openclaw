// A same-session work-wake timer inherits the async-work scope of the turn that armed it. Once
// that scope closes, the fired dispatch must own a fresh scope or the successor's tracked work is
// refused.
import { afterEach, describe, expect, it, vi } from "vitest";
import { AsyncWorkScope, trackAsyncWork } from "../../shared/async-work-scope.js";

const tracked: Array<PromiseSettledResult<string>> = [];
// mock-isolation: Stand in for the successor dispatch with one tracked step; the wake timer and its async-work scope stay on their production paths.
vi.mock("./detached-generation.js", () => ({
  // Stand in for dispatchPendingContinuationWork: the successor's first tracked step.
  runOnCurrentPluginGeneration: async () => {
    tracked.push(...(await Promise.allSettled([trackAsyncWork(async () => "tracked")])));
    return { dispatched: 0, failed: 0, reaped: 0 };
  },
}));

const { rearmContinuationWorkDispatch, resetContinuationWorkDispatchForTests } =
  await import("./work-dispatch.js");

describe("continuation work wake ownership", () => {
  afterEach(() => {
    tracked.length = 0;
    resetContinuationWorkDispatchForTests();
  });

  it("fires the work hedge in its own work scope after the arming scope closes", async () => {
    const armingScope = new AsyncWorkScope();
    // Real Node timers carry the arming async context, as in production.
    armingScope.run(() => rearmContinuationWorkDispatch("agent:main:discord:channel:work-scope"));
    await armingScope.drain();
    await vi.waitFor(() => expect(tracked).toHaveLength(1));
    expect(tracked).toEqual([{ status: "fulfilled", value: "tracked" }]);
  });
});
