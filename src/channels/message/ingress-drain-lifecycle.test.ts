import { describe, expect, it, vi } from "vitest";
import { diagnosticLogger } from "../../logging/diagnostic-runtime.js";
import { bindIngressLifecycleToReplyOptions } from "./ingress-drain-lifecycle.js";

describe("channel ingress drain lifecycle", () => {
  it("binds only the reply-lane ownership surface", async () => {
    const abort = new AbortController();
    const calls: string[] = [];
    const queuedPreparation = {
      claim: { id: "event", claim: { token: "test-token" } },
      needsIsolation: true,
      markPreparing: async () => {
        calls.push("preparing");
        return true;
      },
      yieldClaim: async () => true,
    };
    const bound = bindIngressLifecycleToReplyOptions({
      abortSignal: abort.signal,
      queuedPreparation,
      onAdoptionFinalizing: () => {
        calls.push("finalizing");
      },
      onFailed: () => {
        calls.push("failed");
      },
      onCancelled: () => {
        calls.push("cancelled");
      },
      onAdopted: () => {
        calls.push("adopted");
      },
      onDeferred: () => {
        calls.push("deferred");
      },
      onDeferredHeartbeat: () => {
        calls.push("heartbeat");
      },
      deferredHeartbeatIntervalMs: 1_234,
      onAbandoned: () => {
        calls.push("abandoned");
      },
    });

    expect(bound.turnAdoptionLifecycle).toMatchObject({
      admission: "exclusive",
      abortSignal: abort.signal,
      deferredHeartbeatIntervalMs: 1_234,
    });
    expect("onFailed" in bound.turnAdoptionLifecycle).toBe(false);
    expect("onCancelled" in bound.turnAdoptionLifecycle).toBe(false);
    expect("onAdopted" in bound).toBe(false);
    expect(Object.keys(bound)).toEqual(["turnAdoptionLifecycle"]);
    bound.turnAdoptionLifecycle.onDeferred();
    bound.turnAdoptionLifecycle.onDeferredHeartbeat?.();
    await bound.turnAdoptionLifecycle.onAbandoned();
    expect(calls).toEqual(["deferred", "heartbeat", "abandoned"]);
    calls.length = 0;
    bound.turnAdoptionLifecycle.onDeferred();
    expect(bound.turnAdoptionLifecycle.queuedPreparation?.needsIsolation).toBe(true);
    expect(await bound.turnAdoptionLifecycle.queuedPreparation?.markPreparing()).toBe(true);
    await bound.turnAdoptionLifecycle.onAdopted();
    expect(calls).toEqual(["deferred", "preparing", "adopted"]);
  });

  it("logs the event and stops after eight failed handback writes", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(diagnosticLogger, "warn").mockImplementation(() => {});
    const failure = new Error("still unavailable");
    const yieldClaim = vi.fn(async () => {
      throw failure;
    });
    try {
      const { turnAdoptionLifecycle } = bindIngressLifecycleToReplyOptions({
        abortSignal: new AbortController().signal,
        queuedPreparation: {
          claim: { id: "event-8", claim: { token: "claim-token" } },
          needsIsolation: false,
          markPreparing: async () => true,
          yieldClaim,
        },
        onAdopted: vi.fn(),
        onAbandoned: vi.fn(),
        onAdoptionFinalizing: vi.fn(),
        onDeferred: vi.fn(),
      });
      const result = turnAdoptionLifecycle
        .queuedPreparation!.yieldClaim()
        .catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      expect(await result).toBe(failure);
      expect(yieldClaim).toHaveBeenCalledTimes(8);
      expect(warn).toHaveBeenLastCalledWith(
        expect.stringContaining(
          "handback write failed for event event-8 after 8 attempt(s); holding claim",
        ),
      );
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });
});
