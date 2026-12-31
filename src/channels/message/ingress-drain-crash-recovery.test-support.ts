import { expectDefined } from "@openclaw/normalization-core";
import { expect, vi } from "vitest";
import type { ChannelIngressDispatchLifecycle } from "./ingress-drain-lifecycle.js";
import { createChannelIngressDrain } from "./ingress-drain.js";
import {
  createTestIngressQueue,
  type IngressDrainTestPayload as Payload,
} from "./ingress-drain.test-helpers.js";

export async function expectBoundedAbandonedClaimRecovery(stateDir: string) {
  let clock = 1_000;
  const now = () => clock;
  const payload = { text: "retained", attachments: [{ id: "attachment-1" }] };
  const openQueue = () => createTestIngressQueue(stateDir, { now });
  const queue = openQueue();
  await queue.enqueue("interrupted", payload, { laneKey: "shared" });
  await queue.enqueue("next", { text: "unrelated" }, { laneKey: "shared" });
  const dispatch = vi.fn(async (_event: unknown, lifecycle: ChannelIngressDispatchLifecycle) => {
    await lifecycle.onAdopted();
  });

  for (const attempt of [1, 2]) {
    const formerOwner = `2147483647:1:00000000-0000-4000-8000-00000000000${attempt}`;
    const ownerId = attempt === 1 ? formerOwner : `${formerOwner}:isolated-replay`;
    expect(await queue.claim("interrupted", { ownerId })).not.toBeNull();
    clock++;
    const reopened = openQueue();
    const drain = createChannelIngressDrain<Payload>({
      queue: reopened,
      now,
      dispatchClaimedEvent: dispatch,
    });
    try {
      expect(await drain.recoverStaleClaims()).toBe(1);
      expect(await drain.recoverStaleClaims()).toBe(0);
      if (attempt === 1) {
        expect(await reopened.listPending()).toMatchObject([
          { id: "interrupted", attempts: 1, payload },
          { id: "next", attempts: 0 },
        ]);
        const clean = expectDefined(await reopened.claim("interrupted"), "clean claim");
        expect(await reopened.release(clean, { recordAttempt: false })).toBe(true);
        expect(await reopened.listPending()).toMatchObject([
          { id: "interrupted", attempts: 1 },
          { id: "next", attempts: 0 },
        ]);
      } else {
        expect(await reopened.prune({ failedMaxEntries: 0, failedTtlMs: 0, now: clock + 1 })).toBe(
          0,
        );
        expect(await reopened.listFailed?.()).toMatchObject([
          { id: "interrupted", attempts: 2, payload },
        ]);
        expect(await drain.drainOnce()).toEqual({ started: 1 });
        await drain.waitForIdle();
        expect(dispatch.mock.calls.map(([event]) => event)).toMatchObject([
          { id: "next", attempts: 0 },
        ]);
        expect(await reopened.resubmit?.("interrupted")).toMatchObject({
          kind: "resubmitted",
          record: { id: "interrupted", attempts: 0, payload },
        });
      }
    } finally {
      drain.dispose();
    }
  }
}
