import { describe, expect, it, vi } from "vitest";
import { createDeferred, awaitGateBeforeSettlement } from "../../../../test/helpers/promise.js";
import { bindIngressLifecycleToReplyOptions } from "../../../channels/message/ingress-drain-lifecycle.js";
import { createQueueCase } from "../queue.case.test-support.js";
import {
  createQueueTestRun as createRun,
  installQueueRuntimeErrorSilencer,
} from "../queue.test-helpers.js";
import { scheduleFollowupDrain } from "./drain.js";
import { enqueueFollowupRun } from "./enqueue.js";
import { clearFollowupQueue } from "./state.js";
import type { FollowupRun } from "./types.js";

installQueueRuntimeErrorSilencer();

function gatedRun(
  prompt: string,
  markPreparing: () => Promise<boolean>,
  needsIsolation = false,
  yieldClaim = vi.fn(async () => true),
) {
  const lifecycle = {
    onAdopted: vi.fn(),
    onAbandoned: vi.fn(),
    onSettled: vi.fn(),
    queuedPreparation: { markPreparing, needsIsolation, yieldClaim },
  };
  return { run: createRun({ prompt, turnAdoptionLifecycle: lifecycle }), lifecycle };
}

function drain(key: string, runs: FollowupRun[], execute: (run: FollowupRun) => Promise<void>) {
  const settled = Promise.all(runs.map((run) => run.controllerInput!.settlement.promise));
  scheduleFollowupDrain(key, execute);
  return settled;
}

describe("queued preparation gate", () => {
  it("waits for every source before reading either source's prompt", async () => {
    const q = createQueueCase();
    const entered = createDeferred();
    const saved = createDeferred<boolean>();
    const first = gatedRun(
      "first",
      vi.fn(async () => true),
    );
    const last = gatedRun("last", async () => {
      entered.resolve();
      return saved.promise;
    });
    const reads: string[] = [];
    for (const { run } of [first, last]) {
      const prompt = run.prompt;
      Object.defineProperty(run, "prompt", {
        configurable: true,
        get: () => {
          reads.push(prompt);
          return prompt;
        },
      });
      expect(q.add(run)).toBe(true);
    }
    reads.length = 0;
    const completed = drain(q.key, [first.run, last.run], q.runFollowup);
    try {
      await awaitGateBeforeSettlement(
        entered.promise,
        completed,
        "ran without waiting for the second source",
      );
      expect(first.lifecycle.queuedPreparation.markPreparing).toHaveBeenCalledOnce();
      expect(reads).toEqual([]);
      expect(q.calls).toEqual([]);
      saved.resolve(true);
      await completed;
      expect(q.calls).toHaveLength(1);
      expect(q.calls[0]?.prompt).toContain("first");
      expect(q.calls[0]?.prompt).toContain("last");
    } finally {
      saved.resolve(false);
      clearFollowupQueue(q.key, "reset");
      await completed;
    }
  });

  it.each(["stale", "uncertain"] as const)(
    "returns all previously marked sources without preparing a batch when a write is %s",
    async (failure) => {
      const q = createQueueCase();
      const first = gatedRun("first", async () => true);
      const second = gatedRun("second", async () => true);
      const last = gatedRun("last", async () => {
        if (failure === "uncertain") {
          throw new Error("write outcome unknown");
        }
        return false;
      });
      for (const { run } of [first, second, last]) {
        expect(q.add(run)).toBe(true);
      }
      const readPrompt = vi.fn(() => "first");
      Object.defineProperty(first.run, "prompt", { get: readPrompt });
      await drain(q.key, [first.run, second.run, last.run], q.runFollowup);
      expect(readPrompt).not.toHaveBeenCalled();
      expect(q.calls).toEqual([]);
      expect(last.lifecycle.queuedPreparation.yieldClaim).not.toHaveBeenCalled();
      for (const { lifecycle } of [first, second]) {
        expect(lifecycle.queuedPreparation.yieldClaim).toHaveBeenCalledOnce();
        expect(lifecycle.onAdopted).not.toHaveBeenCalled();
        expect(lifecycle.onAbandoned).not.toHaveBeenCalled();
        expect(lifecycle.onSettled).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["stale", "uncertain"] as const)(
    "does not fall back to abandonment when handback is %s",
    async (failure) => {
      const q = createQueueCase();
      const first = gatedRun(
        "first",
        async () => true,
        false,
        vi.fn(async () => {
          if (failure === "uncertain") {
            throw new Error("handback outcome unknown");
          }
          return false;
        }),
      );
      const last = gatedRun("last", async () => false);
      expect(q.add(first.run)).toBe(true);
      expect(q.add(last.run)).toBe(true);
      await drain(q.key, [first.run, last.run], q.runFollowup);
      expect(first.lifecycle.queuedPreparation.yieldClaim).toHaveBeenCalledOnce();
      expect(first.lifecycle.onAbandoned).not.toHaveBeenCalled();
      expect(first.lifecycle.onSettled).not.toHaveBeenCalled();
      expect(q.calls).toEqual([]);
    },
  );

  it("answers a returned source once after two transient handback failures", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const q = createQueueCase();
    const started = createDeferred();
    const replay = createRun({ prompt: "replayed" });
    const handback = vi.fn(async () => {
      if (handback.mock.calls.length === 1) {
        started.resolve();
      }
      if (handback.mock.calls.length <= 2) {
        throw new Error("transient write failure");
      }
      expect(q.add(replay)).toBe(true);
      return true;
    });
    const { turnAdoptionLifecycle } = bindIngressLifecycleToReplyOptions({
      abortSignal: new AbortController().signal,
      queuedPreparation: {
        claim: { id: "event", claim: { token: "first-claim" } },
        needsIsolation: false,
        markPreparing: async () => true,
        yieldClaim: handback,
      },
      onAdopted: vi.fn(),
      onAbandoned: vi.fn(),
      onAdoptionFinalizing: vi.fn(),
      onDeferred: vi.fn(),
    });
    const old = gatedRun(
      "old",
      turnAdoptionLifecycle.queuedPreparation!.markPreparing,
      false,
      vi.fn(turnAdoptionLifecycle.queuedPreparation!.yieldClaim),
    ).run;
    const refused = gatedRun("refused", async () => false).run;
    try {
      expect(q.add(old)).toBe(true);
      expect(q.add(refused)).toBe(true);
      const firstSettlement = drain(q.key, [old, refused], q.runFollowup);
      await awaitGateBeforeSettlement(
        started.promise,
        firstSettlement,
        "handback was not attempted",
      );
      await vi.runAllTimersAsync();
      await firstSettlement;
      await replay.controllerInput!.settlement.promise;
      expect(handback).toHaveBeenCalledTimes(3);
      expect(old.turnAdoptionLifecycle?.onAbandoned).not.toHaveBeenCalled();
      expect(q.calls.map(({ prompt }) => prompt)).toEqual(["replayed"]);
    } finally {
      clearFollowupQueue(q.key, "reset");
      vi.useRealTimers();
    }
  });

  it("does not dispatch an old claim when its preparation write completes after retirement", async () => {
    const q = createQueueCase();
    const entered = createDeferred();
    const saved = createDeferred<boolean>();
    const old = gatedRun("old", async () => {
      entered.resolve();
      return saved.promise;
    });
    expect(q.add(old.run)).toBe(true);
    const completed = drain(q.key, [old.run], q.runFollowup);
    try {
      await awaitGateBeforeSettlement(
        entered.promise,
        completed,
        "ran without the preparation write",
      );
      clearFollowupQueue(q.key, "reset");
      saved.resolve(true);
      await completed;
      expect(q.calls).toEqual([]);
      expect(old.lifecycle.onAdopted).not.toHaveBeenCalled();
    } finally {
      saved.resolve(false);
      clearFollowupQueue(q.key, "reset");
      await completed;
    }
  });

  it("keeps a marked source out of a mixed batch without moving its followers ahead", async () => {
    const q = createQueueCase();
    const sources = [
      gatedRun("before", async () => true),
      gatedRun("marked", async () => true, true),
      gatedRun("after", async () => true),
    ].map(({ run }) => run);
    for (const run of sources) {
      expect(q.add(run)).toBe(true);
    }
    await drain(q.key, sources, q.runFollowup);
    expect(q.calls.map(({ prompt }) => prompt)).toEqual(["before", "marked", "after"]);
  });
  it("does not allow a later priority source to pass a marked waiter", async () => {
    const q = createQueueCase();
    const marked = gatedRun("marked", async () => true, true).run;
    const follower = createRun({ prompt: "priority follower" });
    expect(q.add(marked)).toBe(true);
    expect(
      enqueueFollowupRun(q.key, follower, q.settings, "none", undefined, false, {
        position: "front",
      }),
    ).toBe(true);
    await drain(q.key, [marked, follower], q.runFollowup);
    expect(q.calls.map(({ prompt }) => prompt)).toEqual(["marked", "priority follower"]);
  });
});
