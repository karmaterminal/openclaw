import { describe, expect, it, vi } from "vitest";
import { createDeferred, awaitGateBeforeSettlement } from "../../../../test/helpers/promise.js";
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

  it("drops a stale source without abandonment or handing back its earlier neighbor", async () => {
    const q = createQueueCase();
    const a = gatedRun("A", async () => true);
    const b = gatedRun("B", async () => false);
    const c = gatedRun("C", async () => true, true);
    for (const { run } of [a, b, c]) {
      expect(q.add(run)).toBe(true);
    }
    try {
      await drain(q.key, [a.run, b.run, c.run], q.runFollowup);
      expect(q.calls.map(({ prompt }) => prompt)).toEqual(["A", "C"]);
      expect(a.lifecycle.queuedPreparation.yieldClaim).not.toHaveBeenCalled();
      expect(b.lifecycle.onAbandoned).not.toHaveBeenCalled();
      expect(b.lifecycle.onSettled).not.toHaveBeenCalled();
    } finally {
      clearFollowupQueue(q.key, "reset");
    }
  });

  it("retries a transient preparation write before running the original batch once", async () => {
    const q = createQueueCase();
    const a = gatedRun(
      "A",
      vi.fn(async () => true),
    );
    const save = vi.fn(async () => true).mockRejectedValueOnce(new Error("transient"));
    const b = gatedRun("B", save);
    const c = gatedRun("C", async () => true, true);
    for (const { run } of [a, b, c]) {
      expect(q.add(run)).toBe(true);
    }
    try {
      await drain(q.key, [a.run, b.run, c.run], q.runFollowup);
      expect(save).toHaveBeenCalledTimes(2);
      expect(q.calls).toHaveLength(2);
      expect(q.calls[0]?.prompt).toContain("A");
      expect(q.calls[0]?.prompt).toContain("B");
      expect(q.calls[1]?.prompt).toBe("C");
      for (const { lifecycle } of [a, b]) {
        expect(lifecycle.onAbandoned).not.toHaveBeenCalled();
        expect(lifecycle.queuedPreparation.yieldClaim).not.toHaveBeenCalled();
      }
    } finally {
      clearFollowupQueue(q.key, "reset");
    }
  });

  it("fences the conversation after exhausted preparation retries, including new arrivals", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const q = createQueueCase();
    const entered = createDeferred();
    const saved = createDeferred<boolean>();
    const a = gatedRun("A", async () => true);
    const save = vi.fn(async () => {
      entered.resolve();
      return saved.promise;
    });
    const b = gatedRun("B", save);
    const c = gatedRun("C", async () => true, true);
    const later = gatedRun("new arrival", async () => true);
    try {
      for (const { run } of [a, b, c]) {
        expect(q.add(run)).toBe(true);
      }
      const completed = drain(q.key, [a.run, b.run, c.run], q.runFollowup);
      await awaitGateBeforeSettlement(entered.promise, completed, "preparation did not start");
      saved.reject(new Error("persistent write failure"));
      await vi.runAllTimersAsync();
      expect(save).toHaveBeenCalledTimes(3);
      expect(q.add(later.run)).toBe(true);
      scheduleFollowupDrain(q.key, q.runFollowup);
      await vi.runAllTimersAsync();
      expect(save).toHaveBeenCalledTimes(3);
      expect(q.calls).toEqual([]);
      for (const { lifecycle } of [a, b, c, later]) {
        expect(lifecycle.onAbandoned).not.toHaveBeenCalled();
        expect(lifecycle.queuedPreparation.yieldClaim).not.toHaveBeenCalled();
      }
    } finally {
      saved.resolve(false);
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
