import { afterEach, describe, expect, it, vi } from "vitest";
import { drainSystemEventEntries } from "../../infra/system-events.js";
import type { ContinueWorkRequest } from "../continuation/types.js";
import {
  markContinueWorkRequestsDecided,
  withContinueWorkElectionNotice,
} from "./agent-runner-continuation-lost.js";

const sessionKey = "agent:main:lost-election";
const notices = () => drainSystemEventEntries(sessionKey).map((event) => event.text);
const request = (): ContinueWorkRequest => ({ reason: "check the build", delaySeconds: 0 });
const unsaved = async () => {
  throw new Error("database unavailable");
};

describe("continue_work requests of a turn that fails to settle", () => {
  afterEach(() => {
    drainSystemEventEntries(sessionKey);
  });

  it("tells the session once that no turn is coming, and keeps the failure", async () => {
    const release = vi.fn();
    const requests = [
      // SAFETY: Only the authority's release is used when a request is dropped.
      { ...request(), operatorContinuation: { release } } as unknown as ContinueWorkRequest,
    ];
    const settle = () => withContinueWorkElectionNotice({ sessionKey, requests }, unsaved);
    await expect(settle()).rejects.toThrow("database unavailable");
    await expect(settle()).rejects.toThrow("database unavailable");
    expect(release).toHaveBeenCalledOnce();
    expect(notices()).toEqual([expect.stringContaining("were not scheduled")]);
  });

  it("stays quiet for a turn without a request and for one that scheduling answered", async () => {
    const decided = [request()];
    markContinueWorkRequestsDecided(decided);
    for (const requests of [undefined, [], decided]) {
      await expect(
        withContinueWorkElectionNotice({ sessionKey, requests }, unsaved),
      ).rejects.toThrow("database unavailable");
    }
    await withContinueWorkElectionNotice({ sessionKey, requests: [request()] }, async () => {});
    expect(notices()).toEqual([]);
  });
});
