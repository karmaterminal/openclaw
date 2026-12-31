import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { drainSystemEventEntries } from "../../infra/system-events.js";
import type { ContinueWorkRequest } from "../continuation/types.js";
import { withContinueWorkElectionNotice } from "./agent-runner-continuation-lost.js";
import { scheduleReplyContinuation } from "./agent-runner-continuation-schedule.js";

const counts = vi.hoisted(() => vi.fn());
vi.mock("../continuation/delegate-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../continuation/delegate-store.js")>()),
  resolveQueuedDelegateCounts: counts,
}));

const sessionKey = "agent:main:lost-count-read";
const notices = () => drainSystemEventEntries(sessionKey).map((event) => event.text);

function settle(maxChainLength: number, request: ContinueWorkRequest) {
  const cfg = {
    agents: { defaults: { continuation: { enabled: true, maxChainLength } } },
  } as OpenClawConfig;
  return withContinueWorkElectionNotice({ sessionKey, requests: [request] }, async () => {
    await scheduleReplyContinuation({
      cfg,
      sessionKey,
      // SAFETY: Admission stops before it reads more of the run than its owner.
      followupRun: { run: { agentId: "main", sessionId: "s1", config: cfg } } as never,
      runId: "run-1",
      usage: undefined,
      effectiveContinuationSignal: { kind: "work", delayMs: 0 },
      continuationExtractionFromBracket: false,
      effectiveContinueWorkRequests: [request],
      continuationWorkReason: request.reason,
      internalBracketTraceparent: undefined,
      // SAFETY: Neither case reaches the chain state.
      continuation: {} as never,
      getActiveSessionEntry: () => undefined,
    });
    throw new Error("settling failed later");
  });
}

describe("continue_work when the queued-delegate count cannot be read", () => {
  afterEach(() => {
    counts.mockReset();
    drainSystemEventEntries(sessionKey);
  });

  it("tells the session once that no turn is coming, and drops the authority", async () => {
    counts.mockRejectedValue(new Error("database unavailable"));
    const release = vi.fn();
    // SAFETY: Only the authority's release is used when a request is dropped.
    const request = {
      reason: "check the build",
      delaySeconds: 0,
      operatorContinuation: { release },
    } as unknown as ContinueWorkRequest;
    await expect(settle(10, request)).rejects.toThrow("database unavailable");
    expect(release).toHaveBeenCalledOnce();
    expect(notices()).toEqual([expect.stringContaining("were not scheduled")]);
  });

  it("adds no second notice when admission already refused and the turn fails later", async () => {
    counts.mockResolvedValue({ pending: 1, delayed: 0 });
    await expect(settle(1, { reason: "check the build", delaySeconds: 0 })).rejects.toThrow();
    expect(notices()).toEqual([expect.stringContaining("chain length 1 reached")]);
  });
});
