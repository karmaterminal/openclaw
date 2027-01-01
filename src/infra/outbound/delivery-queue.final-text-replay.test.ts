import { beforeEach, describe, expect, it, vi } from "vitest";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { PlatformMessageNotDispatchedError } from "./deliver-types.js";
import { recoverPendingDeliveries, type DeliverFn } from "./delivery-queue-recovery.js";
import {
  claimDeliveryPlatformSendAttempt,
  enqueueDelivery,
  markDeliveryPlatformSendAttemptStarted,
  reserveDeliveryAttempt,
} from "./delivery-queue-storage.js";
import {
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
  loadPendingDeliveries,
  readQueueStatus,
  readQueuedEntry,
  setQueuedEntryState,
} from "./delivery-queue.test-helpers.js";

const resolveAdapter = vi.hoisted(() => vi.fn());
vi.mock("./channel-resolution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./channel-resolution.js")>()),
  resolveOutboundChannelMessageAdapter: resolveAdapter,
}));

describe("final text replay after a crash mid-send", () => {
  const { tmpDir } = installDeliveryQueueTmpDirHooks();
  beforeEach(() => resolveAdapter.mockReset());

  it.each([
    ["no reconciliation", undefined, 1, 0],
    ["no reconciliation with blind replay disabled", undefined, 1, 0, false],
    ["unresolved reconciliation", { status: "unresolved", error: "lookup failed" }, 1, 0],
    ["reconciled as sent", { status: "sent", messageId: "platform-1" }, 1, 0],
    ["a second crash, during the resend", undefined, 2, 0],
    ["no reconciliation, though a resend would be refused before connecting", undefined, 1, 0],
    ["reconciled as not sent", { status: "not_sent" }, 1, 0],
  ] as const)("%s", async (_label, reconcile, startedAttempts, expectedSends, replay?: false) => {
    const held = reconcile?.status !== "sent";
    if (reconcile) {
      resolveAdapter.mockReturnValue({
        durableFinal: {
          capabilities: { reconcileUnknownSend: true },
          reconcileUnknownSend: vi.fn().mockResolvedValue(reconcile),
        },
      });
    }
    const id = await enqueueDelivery(
      {
        channel: "demo-channel-a",
        to: "+1",
        payloads: [{ text: "Saved final answer" }],
        ...(replay === false ? {} : { retryAmbiguousFinalText: true }),
        requiresProducerClaim: true,
      },
      tmpDir(),
    );
    const claimId = await claimDeliveryPlatformSendAttempt(id, tmpDir());
    for (let attempt = 0; attempt < startedAttempts; attempt++) {
      await reserveDeliveryAttempt(id, 5, tmpDir(), claimId);
    }
    await markDeliveryPlatformSendAttemptStarted(id, tmpDir(), undefined, claimId);
    setQueuedEntryState(tmpDir(), id, { retryCount: 0, availableAt: Date.now() - 1 });
    expect((await loadPendingDeliveries(tmpDir()))[0]).toMatchObject({
      attemptCount: startedAttempts,
      recoveryState: "send_attempt_started",
    });
    const deliver = vi.fn<DeliverFn>(async (params) => {
      await markDeliveryPlatformSendAttemptStarted(
        id,
        tmpDir(),
        undefined,
        params.deliveryProducerClaimId,
      );
      await params.onPlatformSendStart?.({});
      return [{ channel: "demo-channel-a", messageId: "recovered-final" }];
    });
    const log = createRecoveryLog();
    await recoverPendingDeliveries({ deliver, log, cfg: {}, stateDir: tmpDir() });
    if (held) {
      const expectHeld = () => {
        expect(deliver).not.toHaveBeenCalled();
        expect(readQueueStatus(tmpDir(), id)).toBe("held");
        expect(readQueuedEntry(tmpDir(), id)).toMatchObject({
          channel: "demo-channel-a",
          to: "+1",
          attemptCount: startedAttempts,
          recoveryState: "unknown_after_send",
          lastError: expect.stringContaining(
            {
              none: "no conclusive channel receipt",
              not_sent: "answered not_sent",
              unresolved: "lookup failed",
              sent: "",
            }[reconcile?.status ?? "none"],
          ),
          unresolvedAt: expect.any(Number),
          preparedBatch: {
            entries: [{ status: "accepted", payload: { text: "Saved final answer" } }],
          },
        });
      };
      expectHeld();
      await closeStateDatabaseForTest();
      using _ = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
      await recoverPendingDeliveries({ deliver, log, cfg: {}, stateDir: tmpDir() });
      expectHeld();
    }
    expect(deliver).toHaveBeenCalledTimes(expectedSends);
    expect(await loadPendingDeliveries(tmpDir())).toHaveLength(0);
    if (startedAttempts === 2) {
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("held unresolved"));
    }
  });
});
