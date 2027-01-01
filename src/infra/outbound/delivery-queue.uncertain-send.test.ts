import fs from "node:fs/promises";
import { getEnvironmentData } from "node:worker_threads";
import { afterAll, assert, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import { installPostgresStateFixture } from "../../state/openclaw-state-db.postgres-fixture.test-support.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { withEngineStoreAdmission } from "../database-engine/admission-scope.js";
import { resetDatabaseEngineSelectionForTest } from "../database-engine/context.test-support.js";
import {
  captureDeliveryQueueStateContext,
  pruneExpiredDeliveryQueueTombstones,
} from "../delivery-queue-sqlite.js";
import { updateDeliveryQueueEntryInDatabase } from "../delivery-queue-sqlite.kernel.js";
import { pruneOrphanedDeliveryQueueMedia } from "./delivery-queue-media-spool.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "./delivery-queue-media-staging.js";
import {
  recoverLiveFinalDelivery,
  recoverPendingDeliveries,
  type DeliverFn,
} from "./delivery-queue-recovery.js";
import {
  claimDeliveryPlatformSendAttempt,
  enqueueDelivery,
  failDeliveryAfterPlatformSend,
  holdUnresolvedOutboundDelivery,
  loadUnfinishedDeliveries,
  markDeliveryPlatformSendAttemptStarted,
  reserveDeliveryAttempt,
  stageDeliveryFailureSettlement,
} from "./delivery-queue-storage.js";
import {
  createQueueMedia,
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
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

function expireProducerLease(stateDir: string, id: string) {
  const options = { env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } };
  withEngineStoreAdmission(() => {
    const database = openOpenClawStateDatabase(options);
    runOpenClawStateWriteTransaction(
      (transaction) =>
        updateDeliveryQueueEntryInDatabase(
          transaction,
          OUTBOUND_DELIVERY_QUEUE_NAME,
          id,
          (entry) => ({
            ...entry,
            availableAt: Date.now() - 1,
          }),
        ),
      { ...options, database },
      { operationLabel: "simulate expired delivery producer in test" },
    );
  });
}

function readStoredDelivery(stateDir: string, id: string) {
  return withEngineStoreAdmission(() => {
    const { db } = openOpenClawStateDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
    });
    const row = db
      .prepare(
        `SELECT id, status, channel, target, account_id, session_key, last_error, recovery_state, entry_json
       FROM delivery_queue_entries WHERE queue_name = ? AND id = ?`,
      )
      .get(OUTBOUND_DELIVERY_QUEUE_NAME, id) as
      | {
          id: string;
          status: string;
          channel: string | null;
          target: string | null;
          account_id: string | null;
          session_key: string | null;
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
      unresolvedAt?: number;
    } = JSON.parse(row.entry_json);
    return {
      id: row.id,
      channel: row.channel,
      to: row.target,
      accountId: row.account_id,
      sessionKey: row.session_key,
      unresolvedAt: entry.unresolvedAt,
      payloads: entry.preparedBatch && preparedOutboundPayloads(entry.preparedBatch),
      reason: row.last_error ?? entry.lastError ?? entry.settlement?.error,
      disposition:
        row.status === "held" && row.recovery_state === "unknown_after_send"
          ? "unresolved"
          : row.status,
    };
  });
}

describe("durable custody when platform arrival is uncertain", () => {
  const { tmpDir } = installDeliveryQueueTmpDirHooks();
  beforeEach(() => resolveAdapter.mockReset());
  const connection: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
  if (typeof connection === "string") {
    beforeAll(() => installPostgresStateFixture(connection, "uncertain_send_1735"));
    afterAll(async () => {
      await closeStateDatabaseForTest();
      resetDatabaseEngineSelectionForTest();
    });
  }

  it.each([
    {
      name: "accepted final text, receipt lost",
      firstArrival: true,
      ordinary: true,
      answersNotSent: false,
    },
    {
      name: "final text never arrived, no proof",
      firstArrival: false,
      ordinary: true,
      answersNotSent: false,
    },
    {
      name: "accepted non-final payload, receipt lost",
      firstArrival: true,
      ordinary: false,
      answersNotSent: false,
    },
    {
      name: "channel finds nothing under the delivery ID",
      firstArrival: false,
      ordinary: true,
      answersNotSent: true,
    },
  ])("$name", async ({ firstArrival, ordinary, answersNotSent }) => {
    const stateDir = tmpDir();
    const payloads = ordinary ? finalPayloads : attachmentPayloads;
    const expectedArrival = { ...route, payloads };
    const accountId = "synthetic-account";
    const sessionKey = "agent:main:synthetic-session";
    const arrivals: { channel: string; to: string; payloads: ReplyPayload[] }[] = [];
    const receive = (message: (typeof arrivals)[number]) => {
      arrivals.push(structuredClone(message));
      return [{ channel: message.channel, messageId: `stand-in-${arrivals.length}` }];
    };
    const reconcileUnknownSend = vi.fn().mockResolvedValue({ status: "not_sent" });
    if (answersNotSent) {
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
        accountId,
        session: { key: sessionKey },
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
    expireProducerLease(stateDir, id);

    await closeStateDatabaseForTest();
    expect(await loadUnfinishedDeliveries(stateDir)).toMatchObject([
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
    const expectedArrivals = firstArrival ? [expectedArrival] : [];
    const expectedRecord = {
      id,
      ...route,
      payloads,
      reason: expect.stringMatching(/unknown|uncertain|send_attempt_started|no receipt/i),
      disposition: "unresolved",
      accountId,
      sessionKey,
      unresolvedAt: expect.any(Number),
    };

    await recover();
    expect
      .soft(
        arrivals.map((arrival) => arrival),
        "receiver after recovery",
      )
      .toEqual(expectedArrivals);
    expect(reconcileUnknownSend).toHaveBeenCalledTimes(answersNotSent ? 1 : 0);
    expect
      .soft(readStoredDelivery(stateDir, id), "unresolved record after recovery")
      .toEqual(expectedRecord);

    await pruneExpiredDeliveryQueueTombstones(stateDir);
    await pruneOrphanedDeliveryQueueMedia({ stateDir });
    await closeStateDatabaseForTest();
    expect
      .soft(readStoredDelivery(stateDir, id), "unresolved record after cleanup and reopen")
      .toEqual(expectedRecord);
    await recover();
    expect.soft(arrivals, "receiver after second recovery").toEqual(expectedArrivals);
    expect
      .soft(readStoredDelivery(stateDir, id), "unresolved record after second recovery")
      .toEqual(expectedRecord);
  });

  async function enqueueStarted(stateDir: string, payloads: ReplyPayload[] = finalPayloads) {
    const id = await enqueueDelivery(
      { ...route, payloads, requiresProducerClaim: true, retryAmbiguousFinalText: true },
      stateDir,
    );
    const claim = await claimDeliveryPlatformSendAttempt(id, stateDir);
    assert(claim);
    await reserveDeliveryAttempt(id, 5, stateDir, claim);
    await markDeliveryPlatformSendAttemptStarted(id, stateDir, undefined, claim);
    return { id, claim };
  }

  it("settles a confirmed platform receipt without sending again", async () => {
    const stateDir = tmpDir();
    const { id } = await enqueueStarted(stateDir);
    expireProducerLease(stateDir, id);
    await closeStateDatabaseForTest();
    const messageId = "prior-platform-receipt";
    const reconcileUnknownSend = vi.fn().mockResolvedValue({
      status: "sent",
      receipt: createMessageReceiptFromOutboundResults({ results: [{ messageId }] }),
    });
    resolveAdapter.mockReturnValue({
      durableFinal: { capabilities: { reconcileUnknownSend: true }, reconcileUnknownSend },
    });
    const deliver = vi.fn<DeliverFn>();
    const result = await recoverPendingDeliveries({
      stateDir,
      cfg: {},
      deliver,
      log: createRecoveryLog(),
    });
    expect(result).toMatchObject({ recovered: 1, failed: 0 });
    expect(reconcileUnknownSend).toHaveBeenCalledOnce();
    expect(deliver).not.toHaveBeenCalled();
    expect(readStoredDelivery(stateDir, id)).toBeUndefined();
  });

  it.each(["confirm", "confirm on the last lookup", "exhaust", "hold"] as const)(
    "handles receipt lookup retries without sending: %s",
    async (outcome) => {
      const stateDir = tmpDir();
      const { id } = await enqueueStarted(stateDir, attachmentPayloads);
      expireProducerLease(stateDir, id);
      await closeStateDatabaseForTest();
      const reconcileUnknownSend = vi.fn().mockResolvedValue({
        status: "unresolved",
        retryable: outcome !== "hold",
        error: "provider lookup unavailable",
      });
      // The started send spends no lookup: five retries follow the first answer.
      const confirmAt = { confirm: 2, "confirm on the last lookup": 6, exhaust: 0, hold: 0 }[
        outcome
      ];
      if (confirmAt) {
        for (let lookup = 1; lookup < confirmAt; lookup++) {
          reconcileUnknownSend.mockResolvedValueOnce({
            status: "unresolved",
            retryable: true,
            error: "provider lookup unavailable",
          });
        }
        reconcileUnknownSend.mockResolvedValueOnce({
          status: "sent",
          receipt: createMessageReceiptFromOutboundResults({
            results: [{ messageId: "existing-platform-message" }],
          }),
        });
      }
      resolveAdapter.mockReturnValue({
        durableFinal: { capabilities: { reconcileUnknownSend: true }, reconcileUnknownSend },
      });
      const deliver = vi.fn<DeliverFn>();
      const recover = () =>
        recoverPendingDeliveries({ stateDir, cfg: {}, deliver, log: createRecoveryLog() });
      let now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        await recover();
        expect(reconcileUnknownSend).toHaveBeenCalledOnce();
        if (outcome !== "hold") {
          expect(readStoredDelivery(stateDir, id)).toMatchObject({
            disposition: "pending",
            payloads: attachmentPayloads,
          });
          await closeStateDatabaseForTest();
          await recover();
          expect(reconcileUnknownSend).toHaveBeenCalledOnce();
          const totalLookups = confirmAt || 6;
          for (let lookup = 2; lookup <= totalLookups; lookup++) {
            now += 601_000;
            await recover();
            expect(reconcileUnknownSend).toHaveBeenCalledTimes(lookup);
          }
        }
        if (confirmAt) {
          expect(readStoredDelivery(stateDir, id)).toBeUndefined();
        } else {
          await pruneExpiredDeliveryQueueTombstones(stateDir);
          await closeStateDatabaseForTest();
          expect(readStoredDelivery(stateDir, id)).toMatchObject({
            disposition: "unresolved",
            payloads: attachmentPayloads,
            reason: expect.stringContaining("provider lookup unavailable"),
          });
          now += 601_000;
          await recover();
          expect(reconcileUnknownSend).toHaveBeenCalledTimes(outcome === "hold" ? 1 : 6);
        }
        expect(deliver).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("retains an unknown settlement interrupted on the old build", async () => {
    const stateDir = tmpDir();
    const { id, claim } = await enqueueStarted(stateDir, attachmentPayloads);
    const [entry] = await loadUnfinishedDeliveries(stateDir);
    assert(entry);
    assert(
      await stageDeliveryFailureSettlement(
        entry,
        { outcome: "unknown", error: "old interrupted send", unknownSendCleanup: true },
        stateDir,
        claim,
        captureDeliveryQueueStateContext(stateDir),
      ),
    );
    expect(readStoredDelivery(stateDir, id)?.disposition).toBe("failed");
    await closeStateDatabaseForTest();
    const deliver = vi.fn<DeliverFn>();
    const recover = () =>
      recoverPendingDeliveries({ stateDir, cfg: {}, deliver, log: createRecoveryLog() });
    expect(await recover()).toMatchObject({ recovered: 0, failed: 0 });
    await pruneExpiredDeliveryQueueTombstones(stateDir);
    await closeStateDatabaseForTest();
    await recover();
    expect(deliver).not.toHaveBeenCalled();
    expect(readStoredDelivery(stateDir, id)).toMatchObject({
      id,
      ...route,
      disposition: "unresolved",
      payloads: attachmentPayloads,
      reason: expect.stringContaining("interrupted settlement"),
      unresolvedAt: expect.any(Number),
    });
  });

  it("does not retry an ambiguous final in the same process", async () => {
    const stateDir = tmpDir();
    const { id, claim } = await enqueueStarted(stateDir);
    await failDeliveryAfterPlatformSend(id, "transport failure", stateDir, claim, undefined, true);
    const deliver = vi.fn<DeliverFn>();
    const log = createRecoveryLog();
    await recoverLiveFinalDelivery(
      { entryId: id, stateDir, cfg: {}, deliver, log },
      captureDeliveryQueueStateContext(stateDir),
    );
    expect(deliver).not.toHaveBeenCalled();
    expect(readStoredDelivery(stateDir, id)).toMatchObject({
      disposition: "unresolved",
      reason: expect.stringContaining("uncertain"),
    });
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(id));
    expect(log.warn.mock.calls.flat().join(" ")).not.toContain(finalPayloads[0]?.text);
  });

  it("reopens directly from the durable hold and retains an old referenced attachment", async () => {
    const stateDir = tmpDir();
    const attached = await createQueueMedia(stateDir, "000000000001", "synthetic attachment");
    const orphan = await createQueueMedia(stateDir, "000000000002", "synthetic orphan");
    const old = new Date(Date.now() - 2 * 24 * 60 * 60_000);
    await Promise.all([fs.utimes(attached, old, old), fs.utimes(orphan, old, old)]);
    const payloads = [{ text: "held media", mediaUrl: attached }];
    const { id, claim } = await enqueueStarted(stateDir, payloads);
    expect(
      await holdUnresolvedOutboundDelivery(
        { id, platformSendAttemptId: claim, owned: true, reason: "uncertain platform send" },
        stateDir,
        captureDeliveryQueueStateContext(stateDir),
      ),
    ).toBe(true);
    await closeStateDatabaseForTest();

    const deliver = vi.fn<DeliverFn>();
    await recoverPendingDeliveries({ stateDir, cfg: {}, deliver, log: createRecoveryLog() });
    await pruneOrphanedDeliveryQueueMedia({ stateDir });
    await closeStateDatabaseForTest();
    expect(deliver).not.toHaveBeenCalled();
    expect(await fs.readFile(attached, "utf8")).toBe("synthetic attachment");
    await expect(fs.stat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
    expect(readStoredDelivery(stateDir, id)).toMatchObject({
      id,
      disposition: "unresolved",
      payloads,
    });
  });

  it("delivers new work at the same target past fifty unresolved rows", async () => {
    const stateDir = tmpDir();
    const context = captureDeliveryQueueStateContext(stateDir);
    const ids: string[] = [];
    for (let n = 0; n < 50; n++) {
      const { id, claim } = await enqueueStarted(stateDir);
      assert(
        await holdUnresolvedOutboundDelivery(
          { id, platformSendAttemptId: claim, owned: true, reason: "uncertain platform send" },
          stateDir,
          context,
        ),
      );
      ids.push(id);
    }
    const payloads = [{ text: "new work" }];
    await enqueueDelivery({ ...route, payloads }, stateDir);
    await closeStateDatabaseForTest();
    const deliver = vi.fn<DeliverFn>(async () => [
      { channel: route.channel, messageId: "new-work" },
    ]);
    await recoverPendingDeliveries({ stateDir, cfg: {}, deliver, log: createRecoveryLog() });
    expect(deliver).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...route, payloads }),
    );
    expect(ids.map((id) => readStoredDelivery(stateDir, id)?.disposition)).toEqual(
      Array.from({ length: 50 }, () => "unresolved"),
    );
  });
});
