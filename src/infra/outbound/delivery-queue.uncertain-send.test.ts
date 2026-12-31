import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { pruneExpiredDeliveryQueueTombstones } from "../delivery-queue-sqlite.js";
import { pruneOrphanedDeliveryQueueMedia } from "./delivery-queue-media-spool.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "./delivery-queue-media-staging.js";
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
  setQueuedEntryState,
} from "./delivery-queue.test-helpers.js";
import type { PreparedOutboundBatch } from "./prepared-batch.js";
import { preparedOutboundPayloads } from "./prepared-batch.js";

const resolveAdapter = vi.hoisted(() => vi.fn());
vi.mock("./channel-resolution.js", () => ({
  resolveOutboundChannelMessageAdapter: resolveAdapter,
}));

const route = { channel: "demo-channel-a", to: "synthetic-recipient" };
const finalPayloads = [{ text: "Synthetic final answer" }];
const attachmentPayloads = [
  { text: "Synthetic message with attachment", mediaUrls: ["https://example.invalid/proof.ogg"] },
];

function readStoredDelivery(stateDir: string, id: string) {
  const { db } = openOpenClawStateDatabase({
    env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
  });
  const row = db
    .prepare(
      `SELECT id, status, channel, target, last_error, recovery_state, entry_json
       FROM delivery_queue_entries WHERE queue_name = ? AND id = ?`,
    )
    .get(OUTBOUND_DELIVERY_QUEUE_NAME, id) as
    | {
        id: string;
        status: string;
        channel: string | null;
        target: string | null;
        last_error: string | null;
        recovery_state: string | null;
        entry_json: string;
      }
    | undefined;
  if (!row) {
    return undefined;
  }
  const entry: {
    preparedBatch?: PreparedOutboundBatch;
    lastError?: string;
    settlement?: { error?: string };
  } = JSON.parse(row.entry_json);
  return {
    id: row.id,
    channel: row.channel,
    to: row.target,
    payloads: entry.preparedBatch && preparedOutboundPayloads(entry.preparedBatch),
    reason: row.last_error ?? entry.lastError ?? entry.settlement?.error,
    disposition:
      row.status === "pending" && row.recovery_state === "unknown_after_send"
        ? "unresolved"
        : row.status,
  };
}

describe("durable custody when platform arrival is uncertain", () => {
  const { tmpDir } = installDeliveryQueueTmpDirHooks();
  beforeEach(() => resolveAdapter.mockReset());

  it.each([
    {
      name: "accepted final text, receipt lost",
      firstArrival: true,
      ordinary: true,
      provenUnsent: false,
    },
    {
      name: "final text never arrived, no proof",
      firstArrival: false,
      ordinary: true,
      provenUnsent: false,
    },
    {
      name: "accepted non-final payload, receipt lost",
      firstArrival: true,
      ordinary: false,
      provenUnsent: false,
    },
    {
      name: "reconciliation proves the send did not occur",
      firstArrival: false,
      ordinary: true,
      provenUnsent: true,
    },
  ])("$name", async ({ firstArrival, ordinary, provenUnsent }) => {
    const stateDir = tmpDir();
    const payloads = ordinary ? finalPayloads : attachmentPayloads;
    const expectedArrival = { ...route, payloads };
    const arrivals: { channel: string; to: string; payloads: ReplyPayload[] }[] = [];
    const receive = (message: (typeof arrivals)[number]) => {
      arrivals.push(structuredClone(message));
      return [{ channel: message.channel, messageId: `stand-in-${arrivals.length}` }];
    };
    const reconcileUnknownSend = vi.fn().mockResolvedValue({ status: "not_sent" });
    if (provenUnsent) {
      resolveAdapter.mockReturnValue({
        durableFinal: {
          capabilities: { reconcileUnknownSend: true },
          reconcileUnknownSend,
        },
      });
    }
    const id = await enqueueDelivery(
      {
        ...expectedArrival,
        retryAmbiguousFinalText: ordinary ? true : undefined,
        requiresProducerClaim: true,
      },
      stateDir,
    );
    const claim = await claimDeliveryPlatformSendAttempt(id, stateDir);
    assert(claim, "Expected a real producer claim before the simulated crash");
    await reserveDeliveryAttempt(id, 5, stateDir, claim);
    await markDeliveryPlatformSendAttemptStarted(id, stateDir, undefined, claim);
    if (firstArrival) {
      receive(expectedArrival);
    }
    setQueuedEntryState(stateDir, id, { retryCount: 0, availableAt: Date.now() - 1 });

    await closeStateDatabaseForTest();
    expect(await loadPendingDeliveries(stateDir)).toMatchObject([
      { id, ...route, recoveryState: "send_attempt_started", attemptCount: 1 },
    ]);
    expect(readStoredDelivery(stateDir, id)?.payloads).toEqual(payloads);
    expect(arrivals).toEqual(firstArrival ? [expectedArrival] : []);

    const deliver: DeliverFn = async (params) => {
      await markDeliveryPlatformSendAttemptStarted(
        id,
        stateDir,
        undefined,
        params.deliveryProducerClaimId,
      );
      await params.onPlatformSendStart?.({});
      return receive({ channel: params.channel, to: params.to, payloads: params.payloads });
    };
    const recover = () =>
      recoverPendingDeliveries({ cfg: {}, log: createRecoveryLog(), deliver, stateDir });
    const expectedArrivals = firstArrival || provenUnsent ? [expectedArrival] : [];
    const expectedRecord = {
      id,
      ...route,
      payloads,
      reason: expect.stringMatching(/unknown|uncertain|send_attempt_started|no receipt/i),
      disposition: "unresolved",
    };

    await recover();
    expect
      .soft(
        arrivals.map((arrival) => arrival),
        "receiver after recovery",
      )
      .toEqual(expectedArrivals);
    if (provenUnsent) {
      expect(reconcileUnknownSend).toHaveBeenCalledOnce();
    } else {
      expect
        .soft(readStoredDelivery(stateDir, id), "unresolved record after recovery")
        .toEqual(expectedRecord);
    }

    await pruneExpiredDeliveryQueueTombstones(stateDir);
    await pruneOrphanedDeliveryQueueMedia({ stateDir });
    await closeStateDatabaseForTest();
    if (!provenUnsent) {
      expect
        .soft(readStoredDelivery(stateDir, id), "unresolved record after cleanup and reopen")
        .toEqual(expectedRecord);
    }
    await recover();
    expect.soft(arrivals, "receiver after second recovery").toEqual(expectedArrivals);
    if (!provenUnsent) {
      expect
        .soft(readStoredDelivery(stateDir, id), "unresolved record after second recovery")
        .toEqual(expectedRecord);
    }
  });
});
