import fs from "node:fs/promises";
import { getEnvironmentData } from "node:worker_threads";
import { afterAll, assert, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { listAuditEvents } from "../../audit/audit-event-store.js";
import { createAuditEventWriter } from "../../audit/audit-event-writer.js";
import { createAuditEventRecorder } from "../../audit/audit-recorder.js";
import {
  hasTrustedMessageAuditListeners,
  type TrustedMessageAuditEvent,
} from "../../audit/message-audit-events.js";
import { onTrustedMessageAuditEventForTest } from "../../audit/message-audit-events.test-support.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createHookRunner, type HookRunner } from "../../plugins/hooks.js";
import { addTestHook } from "../../plugins/hooks.test-helpers.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createOpenClawDatabaseMaintenanceScope } from "../../state/openclaw-state-db-async-lifecycle.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { installPostgresStateFixture } from "../../state/openclaw-state-db.postgres-fixture.test-support.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withEngineStoreAdmission } from "../database-engine/admission-scope.js";
import { resetDatabaseEngineSelectionForTest } from "../database-engine/context.test-support.js";
import {
  captureDeliveryQueueStateContext,
  pruneExpiredDeliveryQueueTombstones,
} from "../delivery-queue-sqlite.js";
import {
  updateDeliveryQueueEntryInDatabase,
  upsertDeliveryQueueEntryInDatabase,
} from "../delivery-queue-sqlite.kernel.js";
import * as workerStore from "../delivery-queue-worker-store.js";
import { OutboundDeliveryError } from "./deliver-types.js";
import { pruneOrphanedDeliveryQueueMedia } from "./delivery-queue-media-spool.js";
import {
  LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
  OUTBOUND_DELIVERY_QUEUE_NAME,
  OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
} from "./delivery-queue-media-staging.js";
import { migrateLegacyPendingOutboundDeliveries } from "./delivery-queue-migration.js";
import { recoverPendingDeliveries, type DeliverFn } from "./delivery-queue-recovery.js";
import * as storage from "./delivery-queue-storage.js";
import {
  claimDeliveryPlatformSendAttempt,
  enqueueDelivery,
  failDeliveryAfterPlatformSend,
  holdUnresolvedOutboundDelivery,
  loadUnfinishedDeliveries,
  markDeliveryPlatformSendAttemptStarted,
  reserveDeliveryAttempt,
  stageDeliveryFailureSettlement,
  type LegacyQueuedDelivery,
  type QueuedDelivery,
} from "./delivery-queue-storage.js";
import {
  createQueueMedia,
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
  RECOVERY_SUMMARY,
} from "./delivery-queue.test-helpers.js";
import { preparedOutboundPayloads } from "./prepared-batch.js";

const executeOperation = workerStore.executeDeliveryQueueOperation;
const resolveAdapter = vi.hoisted(() => vi.fn());
vi.mock("./channel-resolution.js", () => ({
  resolveOutboundChannelMessageAdapter: resolveAdapter,
}));
const owner = vi.hoisted(() => ({ state: "queued", read: vi.fn(), settle: vi.fn() }));
vi.mock("./delivery-completion.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./delivery-completion.js")>()),
  markDurableDeliveryQueued: owner.read,
  settleDurableDelivery: owner.settle,
}));

const route = { channel: "demo-channel-a", to: "synthetic-recipient" };
const completion = {
  kind: "conversation" as const,
  agentId: "main",
  operationId: "synthetic-operation",
};
const ambiguous = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
const LONG_AGO = 1;
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function withDatabase<T>(stateDir: string, run: (database: OpenClawStateDatabase) => T): T {
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  return withEngineStoreAdmission(() => run(openOpenClawStateDatabase({ env })));
}

function patchRow(stateDir: string, id: string, patch: Partial<QueuedDelivery>) {
  withDatabase(stateDir, (database) =>
    runOpenClawStateWriteTransaction(
      () =>
        updateDeliveryQueueEntryInDatabase(database, OUTBOUND_DELIVERY_QUEUE_NAME, id, (entry) => ({
          ...entry,
          ...patch,
        })),
      { env: { ...process.env, OPENCLAW_STATE_DIR: stateDir }, database },
      { operationLabel: "patch a pending delivery in test" },
    ),
  );
}

function readRow(stateDir: string, id: string) {
  return withDatabase(stateDir, ({ db }) => {
    // SAFETY: The selected columns are both NOT NULL text.
    const row = db
      .prepare("SELECT status, entry_json FROM delivery_queue_entries WHERE id = ?")
      .get(id) as { status: string; entry_json: string } | undefined;
    if (!row) {
      return undefined;
    }
    const entry: QueuedDelivery = JSON.parse(row.entry_json);
    return { status: row.status, entry, payloads: preparedOutboundPayloads(entry.preparedBatch) };
  });
}

describe("what a recorded hold owes its audit, its reason and its owner", () => {
  const { tmpDir } = installDeliveryQueueTmpDirHooks();
  const connection: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
  if (typeof connection === "string") {
    beforeAll(() => installPostgresStateFixture(connection, "unresolved_hold_1735"));
    afterAll(async () => {
      await closeStateDatabaseForTest();
      resetDatabaseEngineSelectionForTest();
    });
  }
  beforeEach(() => {
    resolveAdapter.mockReset();
    recorderIdle = async () => {};
    owner.state = "queued";
    owner.read.mockReset().mockImplementation(async () => ({ state: owner.state }));
    owner.settle.mockReset().mockResolvedValue({ state: "unknown" });
  });

  function reconcileWith(...answers: unknown[]) {
    const reconcileUnknownSend = vi.fn();
    answers.slice(0, -1).forEach((answer) => reconcileUnknownSend.mockResolvedValueOnce(answer));
    reconcileUnknownSend.mockResolvedValue(answers.at(-1));
    resolveAdapter.mockReturnValue({
      durableFinal: { capabilities: { reconcileUnknownSend: true }, reconcileUnknownSend },
    });
    return reconcileUnknownSend;
  }

  async function enqueueStarted(
    texts: string[] = ["synthetic text"],
    params: Partial<Parameters<typeof enqueueDelivery>[0]> = {},
  ) {
    const payloads: ReplyPayload[] = texts.map((text) => ({ text }));
    const id = await enqueueDelivery(
      { ...route, payloads, requiresProducerClaim: true, ...params },
      tmpDir(),
    );
    const claim = await claimDeliveryPlatformSendAttempt(id, tmpDir());
    assert(claim);
    await reserveDeliveryAttempt(id, 5, tmpDir(), claim);
    await markDeliveryPlatformSendAttemptStarted(id, tmpDir(), undefined, claim);
    return { id, claim };
  }

  /** A send that was started, or came back unclear, by a process that is gone. */
  async function enqueueUncertain(
    recoveryState: "send_attempt_started" | "unknown_after_send",
    ...args: Parameters<typeof enqueueStarted>
  ) {
    const started = await enqueueStarted(...args);
    if (recoveryState === "unknown_after_send") {
      const { id, claim } = started;
      await failDeliveryAfterPlatformSend(id, "read ECONNRESET", tmpDir(), claim, undefined, true);
    }
    patchRow(tmpDir(), started.id, { availableAt: LONG_AGO, lastAttemptAt: LONG_AGO });
    await closeStateDatabaseForTest();
    return started;
  }

  async function recover(deliver = vi.fn<DeliverFn>(), cfg: OpenClawConfig = {}) {
    const log = createRecoveryLog();
    const summary = await recoverPendingDeliveries({ cfg, log, deliver, stateDir: tmpDir() });
    if (hasTrustedMessageAuditListeners()) {
      await recorderIdle();
    }
    return { deliver, log, summary };
  }

  async function startPlatformSend(id: string, params: Parameters<DeliverFn>[0]) {
    const claim = params.deliveryProducerClaimId;
    await markDeliveryPlatformSendAttemptStarted(id, tmpDir(), undefined, claim);
    await params.onPlatformSendStart?.({});
  }

  const owesAudit = async (id: string) =>
    (await storage.loadHeldDeliveryIdsOwingAudit(tmpDir())).includes(id);

  /** The mark is cleared in the background, once the recorder has answered. */
  let recorderIdle = async () => {};

  /** The real audit recorder and store. `loses` drops an event the way a crash would. */
  function recordAudits(
    options: { maxPending?: number; messages?: "all" | "direct"; loses?: true } = {},
  ) {
    const writer = createAuditEventWriter({
      scheduler: createTestGatewayScheduler(),
      stateDir: tmpDir(),
      maxPending: options.maxPending,
    });
    const record = vi.fn(writer.record);
    const recorder = createAuditEventRecorder({
      scheduler: createTestGatewayScheduler(),
      getConfig: () => ({ logging: { audit: { messages: options.messages ?? "all" } } }),
      writer: { ...writer, record: options.loses ? record.mockReturnValue(true) : record },
    });
    const unsubscribe = onTrustedMessageAuditEventForTest(recorder.recordMessage);
    return {
      record,
      writer,
      stop: async () => {
        unsubscribe();
        await writer.stop();
      },
    };
  }

  async function storedAudits() {
    const env = { ...process.env, OPENCLAW_STATE_DIR: tmpDir() };
    const { events } = await listAuditEvents({
      database: { env },
      filters: { includeMessages: true },
      limit: 20,
    });
    return events.map((event) => ("outcome" in event ? event.outcome : event.kind));
  }

  function captureFinished() {
    recorderIdle = () =>
      vi.waitFor(async () =>
        expect(await storage.loadHeldDeliveryIdsOwingAudit(tmpDir())).toEqual([]),
      );
    const finished: TrustedMessageAuditEvent[] = [];
    const stop = onTrustedMessageAuditEventForTest((event, onSettled) => {
      if (event.action === "message.outbound.finished") {
        finished.push(event);
      }
      onSettled?.();
    });
    return { finished, stop };
  }

  const auditOf = (id: string, index: number, fields: Record<string, unknown>) =>
    expect.objectContaining({
      sourceId: `message:outbound:queue:${id}:payload:${index}`,
      action: "message.outbound.finished",
      ...fields,
    });

  const holdAndStop = async (id: string, claim: string, confirmed?: Record<number, string[]>) => {
    assert(
      await holdUnresolvedOutboundDelivery(
        {
          id,
          platformSendAttemptId: claim,
          owned: true,
          reason: "uncertain platform send",
          confirmedPayloadIds: confirmed,
        },
        tmpDir(),
        captureDeliveryQueueStateContext(tmpDir()),
      ),
    );
    await closeStateDatabaseForTest();
  };

  it("audits a hold once per part, never an active lease or a pending lookup", async () => {
    const lookup = reconcileWith(
      { status: "unresolved", retryable: true, error: "history unavailable" },
      { status: "unresolved", error: "history has a gap" },
    );
    const { id } = await enqueueStarted(["first", "second"], { deliveryCompletion: completion });
    const { finished } = captureFinished();

    await recover();
    expect(readRow(tmpDir(), id)?.status, "active lease").toBe("pending");
    expect(lookup).not.toHaveBeenCalled();
    expect(finished, "active lease").toEqual([]);
    expect(owner.settle, "active lease").not.toHaveBeenCalled();

    patchRow(tmpDir(), id, { availableAt: LONG_AGO });
    await recover();
    expect(readRow(tmpDir(), id)?.status, "waiting for a lookup").toBe("pending");
    expect(lookup).toHaveBeenCalledOnce();
    expect(finished, "waiting for a lookup").toEqual([]);
    expect(owner.settle, "waiting for a lookup").not.toHaveBeenCalled();

    patchRow(tmpDir(), id, { lastAttemptAt: LONG_AGO });
    await recover();
    const expected = [0, 1].map((index) =>
      auditOf(id, index, { outcome: "unknown", status: "unknown", failureStage: "queue" }),
    );
    expect(readRow(tmpDir(), id)?.status, "held").toBe("held");
    expect(finished, "held").toEqual(expected);
    expect(owner.settle, "held").toHaveBeenCalledOnce();

    await recover();
    await pruneExpiredDeliveryQueueTombstones(tmpDir());
    await closeStateDatabaseForTest();
    const { deliver } = await recover();
    expect(finished, "after later recoveries and a restart").toEqual(expected);
    expect(owner.settle).toHaveBeenCalledOnce();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("audits the confirmed part as sent with its message id", async () => {
    const id = await enqueueDelivery(
      { ...route, payloads: [{ text: "first" }, { text: "second" }], requiresProducerClaim: true },
      tmpDir(),
    );
    const { finished } = captureFinished();
    const results = [{ channel: route.channel, messageId: "platform-1" }];
    const send = vi.fn<DeliverFn>(async (params) => {
      await startPlatformSend(id, params);
      throw new OutboundDeliveryError("second part failed", {
        cause: ambiguous,
        results,
        payloadOutcomes: [{ index: 0, status: "sent", results }],
        stage: "platform_send",
      });
    });
    await recover(send);
    expect(finished).toEqual([
      auditOf(id, 0, { outcome: "sent", status: "succeeded", messageId: "platform-1" }),
      auditOf(id, 1, { outcome: "unknown", status: "unknown" }),
    ]);
    expect(readRow(tmpDir(), id)).toMatchObject({
      status: "held",
      entry: { lastError: expect.stringContaining("second part failed") },
    });
    await recover(send);
    expect(finished).toHaveLength(2);
    expect(send).toHaveBeenCalledOnce();
  });

  it("catches up the audit when the process stops between the hold and the audit", async () => {
    const { id, claim } = await enqueueStarted(["first", "second"]);
    const { finished } = captureFinished();
    await holdAndStop(id, claim, { 0: ["platform-1"] });
    expect(readRow(tmpDir(), id)?.status).toBe("held");
    expect(finished, "stopped before the audit").toEqual([]);

    await recover();
    const expected = [
      auditOf(id, 0, { outcome: "sent", messageId: "platform-1" }),
      auditOf(id, 1, { outcome: "unknown" }),
    ];
    expect(finished, "after the restart").toEqual(expected);
    await closeStateDatabaseForTest();
    await recover();
    expect(finished, "after another restart").toEqual(expected);
  });

  describe("keeps its mark until the audit store has every event", () => {
    async function holdTwoParts() {
      const { id, claim } = await enqueueStarted(["first", "second"]);
      await holdAndStop(id, claim, { 0: ["platform-1"] });
      expect(await owesAudit(id)).toBe(true);
      return id;
    }

    /** A process with a working recorder: both parts are stored once and nothing is owed. */
    async function expectCaughtUp(id: string) {
      await closeStateDatabaseForTest();
      const next = recordAudits();
      await recover();
      await vi.waitFor(async () => expect(await owesAudit(id)).toBe(false));
      await recover();
      await next.stop();
      expect(next.record).toHaveBeenCalledTimes(2);
      expect((await storedAudits()).toSorted()).toEqual(["sent", "unknown"]);
      expect(readRow(tmpDir(), id)?.status).toBe("held");
    }

    it("when the process stops before the events are written", async () => {
      const id = await holdTwoParts();
      const lost = recordAudits({ loses: true });
      await recover();
      await lost.stop();
      expect(lost.record).toHaveBeenCalledTimes(2);
      expect(await storedAudits()).toEqual([]);
      expect(await owesAudit(id)).toBe(true);
      await expectCaughtUp(id);
    });

    it("when the process stops after the write but before the mark is cleared", async () => {
      const id = await holdTwoParts();
      const stopped = vi
        .spyOn(workerStore, "executeDeliveryQueueOperation")
        .mockImplementation(async (...args) => {
          if (args[2].type === "deliveryQueue.replaceHeldEntry") {
            throw new Error("process stopped");
          }
          return await executeOperation(...args);
        });
      const first = recordAudits();
      try {
        const { log } = await recover();
        await vi.waitFor(() =>
          expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("process stopped")),
        );
      } finally {
        stopped.mockRestore();
      }
      await first.stop();
      expect(await storedAudits()).toHaveLength(2);
      expect(await owesAudit(id)).toBe(true);
      await expectCaughtUp(id);
    });

    it("when the recorder drops an event because its queue is full", async () => {
      const id = await holdTwoParts();
      const full = recordAudits({ maxPending: 1 });
      await recover();
      await full.stop();
      expect(full.record.mock.results.map(({ value }) => value)).toEqual([true, false]);
      expect(await storedAudits()).toEqual(["sent"]);
      expect(await owesAudit(id)).toBe(true);
      await expectCaughtUp(id);
    });

    it("when the recorder has stopped, and asks it once per run without holding up work", async () => {
      const id = await holdTwoParts();
      const other = await enqueueDelivery(
        { ...route, to: "another-recipient", payloads: [{ text: "innocent" }] },
        tmpDir(),
      );
      const gone = recordAudits();
      await gone.writer.stop();
      const deliver = vi.fn<DeliverFn>(async () => [{ channel: route.channel, messageId: "ok" }]);
      expect((await recover(deliver)).summary.recovered).toBe(1);
      expect(readRow(tmpDir(), other)).toBeUndefined();
      await gone.stop();
      const asked = gone.record.mock.calls.filter(([event]) => event.sourceId.includes(id));
      expect(asked).toHaveLength(2);
      expect(gone.record.mock.results.every(({ value }) => value === false)).toBe(true);
      expect(await owesAudit(id)).toBe(true);
      await expectCaughtUp(id);
    });

    it("unless the policy does not record this conversation", async () => {
      const id = await holdTwoParts();
      const direct = recordAudits({ messages: "direct" });
      await recover();
      await vi.waitFor(async () => expect(await owesAudit(id)).toBe(false));
      await direct.stop();
      expect(direct.record).not.toHaveBeenCalled();
      expect(await storedAudits()).toEqual([]);
    });
  });

  it("leaves the audit owed while it is enabled but this process does not record it", async () => {
    const cfg: OpenClawConfig = { logging: { audit: { messages: "all" } } };
    const { id } = await enqueueUncertain("unknown_after_send");
    await recover(undefined, cfg);
    expect(readRow(tmpDir(), id)?.status).toBe("held");
    const { finished } = captureFinished();
    await recover(undefined, cfg);
    await recover(undefined, cfg);
    expect(finished).toEqual([auditOf(id, 0, { outcome: "unknown" })]);
  });

  it("does not audit sends held while the audit was switched off", async () => {
    await enqueueUncertain("unknown_after_send");
    await recover();
    const { finished } = captureFinished();
    await recover();
    expect(finished).toEqual([]);
  });

  it.each([
    [
      "the channel's lookup error",
      { status: "unresolved", error: "token missing" },
      [/token missing/],
    ],
    ["an insufficient not_sent", { status: "not_sent" }, [/answered not_sent/, /ECONNRESET/]],
    ["an answer without a reason", { status: "unresolved" }, [/inconclusive/, /ECONNRESET/]],
    ["no lookup at all", undefined, [/no conclusive channel receipt/, /ECONNRESET/]],
    ["a refused lookup", "refused", [/not admitted: unsupported_workspace/]],
  ] as const)("records %s as the reason", async (_, answer, reasons) => {
    if (answer === "refused") {
      resolveAdapter.mockReturnValue({
        durableFinal: {
          admitDeferredDelivery: () => ({
            status: "permanent_rejection",
            reason: "unsupported_workspace",
          }),
        },
      });
    } else if (answer) {
      reconcileWith(answer);
    }
    const { id } = await enqueueUncertain("unknown_after_send", undefined, {
      deliveryCompletion: completion,
    });
    const { finished } = captureFinished();
    await recover();
    const row = readRow(tmpDir(), id);
    expect(row).toMatchObject({ status: "held", payloads: [{ text: "synthetic text" }] });
    for (const reason of reasons) {
      expect(row?.entry.lastError).toMatch(reason);
    }
    expect(finished).toEqual([auditOf(id, 0, { outcome: "unknown" })]);
    expect(owner.settle).toHaveBeenCalledExactlyOnceWith(
      completion,
      { platformSendStarted: true },
      tmpDir(),
      expect.anything(),
    );
  });

  it("gives an interrupted old settlement its reason, audit and owner result", async () => {
    const { id, claim } = await enqueueStarted(undefined, { deliveryCompletion: completion });
    const [entry] = await loadUnfinishedDeliveries(tmpDir());
    assert(entry);
    assert(
      await stageDeliveryFailureSettlement(
        entry,
        { outcome: "unknown", error: "old transport failure" },
        tmpDir(),
        claim,
        captureDeliveryQueueStateContext(tmpDir()),
      ),
    );
    await closeStateDatabaseForTest();
    const { finished } = captureFinished();
    await recover();
    await recover();
    expect(readRow(tmpDir(), id)).toMatchObject({
      status: "held",
      entry: { lastError: expect.stringContaining("old transport failure") },
    });
    expect(finished).toEqual([auditOf(id, 0, { outcome: "unknown" })]);
    expect(owner.settle).toHaveBeenCalledOnce();
  });

  it("settles the owner once when the process stops between settling and holding", async () => {
    const { id } = await enqueueUncertain("unknown_after_send", undefined, {
      deliveryCompletion: completion,
    });
    const { finished } = captureFinished();
    owner.settle.mockImplementation(async () => {
      owner.state = "unknown";
      return { state: "unknown" };
    });
    const stopped = vi
      .spyOn(storage, "holdUnresolvedOutboundDelivery")
      .mockRejectedValueOnce(new Error("process stopped"));
    try {
      await recover();
    } finally {
      stopped.mockRestore();
    }
    expect(readRow(tmpDir(), id)?.status).toBe("pending");
    expect(finished).toEqual([]);

    await closeStateDatabaseForTest();
    const { deliver } = await recover();
    await recover();
    expect(readRow(tmpDir(), id)?.status).toBe("held");
    expect(owner.settle).toHaveBeenCalledOnce();
    expect(finished).toEqual([auditOf(id, 0, { outcome: "unknown" })]);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("keeps the row pending, and other work moving, when the owner cannot be settled", async () => {
    const { id } = await enqueueUncertain("unknown_after_send", undefined, {
      deliveryCompletion: completion,
    });
    const other = await enqueueDelivery(
      { ...route, to: "another-recipient", payloads: [{ text: "innocent" }] },
      tmpDir(),
    );
    const { finished } = captureFinished();
    owner.settle.mockRejectedValueOnce(new Error("agent database locked"));
    const deliver = vi.fn<DeliverFn>(async () => [{ channel: route.channel, messageId: "ok" }]);
    await recover(deliver);
    expect(readRow(tmpDir(), id)?.status).toBe("pending");
    expect(readRow(tmpDir(), other)).toBeUndefined();
    expect(finished).toEqual([auditOf(other, 0, { outcome: "sent" })]);

    await recover(deliver);
    expect(readRow(tmpDir(), id)?.status).toBe("held");
    expect(deliver).toHaveBeenCalledOnce();
  });

  describe("later messages to the same recipient", () => {
    /** An uncertain send, a later message to the same recipient, and one to somebody else. */
    async function enqueueConversation(...args: Parameters<typeof enqueueStarted>) {
      const { id, claim } = await enqueueStarted(...args);
      patchRow(tmpDir(), id, { enqueuedAt: LONG_AGO, availableAt: LONG_AGO });
      const later = await enqueueDelivery({ ...route, payloads: [{ text: "later" }] }, tmpDir());
      const other = await enqueueDelivery(
        { ...route, to: "another-recipient", payloads: [{ text: "innocent" }] },
        tmpDir(),
      );
      const sent: { id: string | undefined; earlier: string | undefined }[] = [];
      const deliver = vi.fn<DeliverFn>(async (params) => {
        sent.push({ id: params.deliveryQueueId, earlier: readRow(tmpDir(), id)?.status });
        return [{ channel: route.channel, messageId: `sent-${sent.length}` }];
      });
      return { id, claim, later, other, sent, deliver };
    }

    it("go out once the earlier send is on hold, and the hold is counted once", async () => {
      const { id, later, other, sent, deliver } = await enqueueConversation();
      const first = await recover(deliver);
      expect(sent).toHaveLength(2);
      expect(sent).toContainEqual({ id: later, earlier: "held" });
      expect(sent).toContainEqual({ id: other, earlier: "held" });
      expect(first.summary).toEqual({ ...RECOVERY_SUMMARY.held, recovered: 2 });
      expect(first.log.info).toHaveBeenCalledWith(
        expect.stringContaining("2 recovered, 0 failed, 1 held (uncertain)"),
      );
      expect((await recover(deliver)).summary).toEqual(RECOVERY_SUMMARY.empty);
      expect(readRow(tmpDir(), id)?.status).toBe("held");
      expect(sent).toHaveLength(2);
    });

    it("wait while the earlier send waits for another lookup", async () => {
      const lookup = reconcileWith(
        { status: "unresolved", retryable: true, error: "history unavailable" },
        { status: "unresolved", error: "history gone" },
      );
      const { id, later, other, sent, deliver } = await enqueueConversation();
      expect((await recover(deliver)).summary).toMatchObject({ held: 0, deferredBackoff: 1 });
      expect(sent).toEqual([{ id: other, earlier: "pending" }]);
      expect((await recover(deliver)).summary).toMatchObject({ held: 0, deferredBackoff: 2 });
      expect(sent).toHaveLength(1);
      expect(lookup).toHaveBeenCalledOnce();
      patchRow(tmpDir(), id, { lastAttemptAt: LONG_AGO });
      expect((await recover(deliver)).summary).toMatchObject({ held: 1, recovered: 1 });
      expect(sent.at(-1)).toEqual({ id: later, earlier: "held" });
    });

    it.each(["started send", "interrupted settlement", "send refused by the channel"] as const)(
      "wait when the hold of a %s could not be written",
      async (kind) => {
        const { id, claim, later, other, sent, deliver } = await enqueueConversation(undefined, {
          deliveryCompletion: completion,
        });
        let write: "holdUnresolvedOutboundDelivery" | "holdInterruptedOutboundSettlement" =
          "holdUnresolvedOutboundDelivery";
        if (kind === "interrupted settlement") {
          write = "holdInterruptedOutboundSettlement";
          const entry = (await loadUnfinishedDeliveries(tmpDir())).find((row) => row.id === id);
          assert(entry);
          assert(
            await stageDeliveryFailureSettlement(
              entry,
              { outcome: "unknown", error: "old transport failure" },
              tmpDir(),
              claim,
              captureDeliveryQueueStateContext(tmpDir()),
            ),
          );
        }
        if (kind === "send refused by the channel") {
          let refused = false;
          resolveAdapter.mockReturnValue({
            durableFinal: {
              admitDeferredDelivery: ({ to }: { to: string }) => {
                if (to !== route.to || refused) {
                  return { status: "allowed" };
                }
                refused = true;
                return { status: "permanent_rejection", reason: "account retired" };
              },
            },
          });
        }
        const failed = vi.spyOn(storage, write).mockRejectedValueOnce(new Error("disk full"));
        try {
          const first = await recover(deliver);
          expect(failed).toHaveBeenCalledOnce();
          expect(first.summary.held).toBe(0);
          expect(first.log.warn).toHaveBeenCalledWith(
            expect.stringContaining("its hold could not be recorded: disk full"),
          );
        } finally {
          failed.mockRestore();
        }
        expect(sent).toEqual([{ id: other, earlier: readRow(tmpDir(), id)?.status }]);
        expect(readRow(tmpDir(), id)?.status).not.toBe("held");
        expect(readRow(tmpDir(), later)?.status).toBe("pending");
        await closeStateDatabaseForTest();
        expect((await recover(deliver)).summary).toMatchObject({ held: 1, recovered: 1 });
        expect(sent.at(-1)).toEqual({ id: later, earlier: "held" });
        expect(sent).toHaveLength(2);
      },
    );
  });

  it("does not settle or audit a row that another sender took over during the lookup", async () => {
    const { id } = await enqueueUncertain("unknown_after_send", undefined, {
      deliveryCompletion: completion,
    });
    const lookup = reconcileWith({ status: "unresolved", error: "history has a gap" });
    lookup.mockImplementation(async () => {
      patchRow(tmpDir(), id, { availableAt: Date.now() + 60_000 });
      return { status: "unresolved", error: "history has a gap" };
    });
    const { finished } = captureFinished();
    await recover();
    expect(readRow(tmpDir(), id)?.status).toBe("pending");
    expect(owner.settle).not.toHaveBeenCalled();
    expect(finished).toEqual([]);
  });

  it.each([
    ["an unclear send answered not_sent", "unknown_after_send", { status: "not_sent" }, undefined],
    [
      "an unclear send with a confirmed part answered not_sent",
      "unknown_after_send",
      { status: "not_sent" },
      { 0: ["platform-1"] },
    ],
    [
      "an unclear send with no conclusive answer",
      "unknown_after_send",
      { status: "unresolved", error: "history has a gap" },
      undefined,
    ],
  ] as const)("never replays %s", async (_, state, answer, confirmed) => {
    reconcileWith(answer);
    const { id } = await enqueueUncertain(state, ["first", "second"], {
      retryAmbiguousFinalText: true,
    });
    if (confirmed) {
      patchRow(tmpDir(), id, { confirmedPayloadIds: { 0: [...confirmed[0]] } });
    }
    const { deliver } = await recover();
    await closeStateDatabaseForTest();
    await recover(deliver);
    expect(deliver).not.toHaveBeenCalled();
    expect(readRow(tmpDir(), id)).toMatchObject({
      status: "held",
      payloads: [{ text: "first" }, { text: "second" }],
    });
  });

  it("holds a started send after not_sent, across a restart", async () => {
    const lookup = reconcileWith({ status: "not_sent" });
    const { id } = await enqueueUncertain("send_attempt_started");
    const { finished } = captureFinished();
    const deliver = vi.fn<DeliverFn>();
    await recover(deliver);
    await closeStateDatabaseForTest();
    await recover(deliver);
    expect(lookup).toHaveBeenCalledOnce();
    expect(deliver).not.toHaveBeenCalled();
    expect(readRow(tmpDir(), id)).toMatchObject({
      status: "held",
      entry: {
        lastError: expect.stringContaining(
          "nothing proves that the original request carried the delivery ID it looked up",
        ),
      },
    });
    expect(finished).toEqual([auditOf(id, 0, { outcome: "unknown" })]);
  });

  describe("legacy rows", () => {
    const attachment = { text: "synthetic legacy caption", mediaUrl: "" };
    const legacy = {
      ...route,
      enqueuedAt: 100,
      retryCount: 0,
      attemptCount: 1,
      platformSendAttemptId: "legacy-attempt",
      platformSendStartedAt: 200,
      deliveryCompletion: completion,
    };
    const cronReceipt = {
      receiptId: "synthetic-receipt",
      storeKey: "synthetic-store",
      jobId: "synthetic-job",
      startedAtMs: 100,
    };
    let source = "";
    beforeEach(async () => {
      source = await createQueueMedia(tmpDir(), "000000000091", "legacy attachment");
      const old = new Date(Date.now() - 2 * 24 * 60 * 60_000);
      await fs.utimes(source, old, old);
    });

    function writeLegacy(queueName: string, entry: LegacyQueuedDelivery) {
      withDatabase(tmpDir(), (database) =>
        runOpenClawStateWriteTransaction(
          () => upsertDeliveryQueueEntryInDatabase({ queueName, entry }, database),
          { env: { ...process.env, OPENCLAW_STATE_DIR: tmpDir() }, database },
          { operationLabel: "seed a legacy delivery in test" },
        ),
      );
    }

    function seedLegacy(
      id: string,
      recoveryState: "send_attempt_started" | "unknown_after_send",
      extra: Partial<LegacyQueuedDelivery> = {},
    ) {
      const payloads = [{ ...attachment, mediaUrl: source }, { text: "second" }];
      const entry: LegacyQueuedDelivery = { ...legacy, id, recoveryState, payloads, ...extra };
      writeLegacy(LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME, entry);
      return payloads;
    }

    // Doctor is the only caller, and it owns database maintenance while it migrates.
    async function migrate(hookRunner?: HookRunner) {
      const log = createRecoveryLog();
      const maintenance = createOpenClawDatabaseMaintenanceScope({
        schemaMaintenance: true,
        assertOwnerCurrent: () => {},
        assertDatabaseAccess: () => {},
      });
      try {
        const result = await maintenance.run(() =>
          migrateLegacyPendingOutboundDeliveries({
            cfg: {},
            log,
            stateDir: tmpDir(),
            hookRunner,
          }),
        );
        return { result, log };
      } finally {
        await maintenance.close();
        await closeStateDatabaseForTest();
      }
    }

    function readLegacy(id: string) {
      return withDatabase(tmpDir(), ({ db }) => {
        // SAFETY: The selected columns are all NOT NULL text.
        const row = db
          .prepare("SELECT queue_name, status, entry_json FROM delivery_queue_entries WHERE id = ?")
          .get(id) as { queue_name: string; status: string; entry_json: string } | undefined;
        if (!row) {
          return undefined;
        }
        const entry: LegacyQueuedDelivery = JSON.parse(row.entry_json);
        return { queueName: row.queue_name, status: row.status, entry };
      });
    }

    async function expectHeldWithContent(id: string, payloads: ReplyPayload[], reason: RegExp) {
      const { finished } = captureFinished();
      const { deliver } = await recover();
      await recover(deliver);
      await pruneExpiredDeliveryQueueTombstones(tmpDir());
      await pruneOrphanedDeliveryQueueMedia({ stateDir: tmpDir() });
      await closeStateDatabaseForTest();
      expect(deliver).not.toHaveBeenCalled();
      expect(readLegacy(id)).toMatchObject({
        queueName: OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
        status: "held",
        entry: {
          ...route,
          payloads,
          recoveryState: "unknown_after_send",
          lastError: expect.stringMatching(reason),
          unresolvedAt: expect.any(Number),
        },
      });
      expect(await fs.readFile(source, "utf8")).toBe("legacy attachment");
      expect(owner.settle).toHaveBeenCalledExactlyOnceWith(
        completion,
        { platformSendStarted: true },
        tmpDir(),
      );
      expect(finished).toEqual(
        payloads.map((_, index) => auditOf(id, index, { outcome: "unknown" })),
      );
    }

    it.each([
      ["not_sent after an unclear send", { status: "not_sent" }, {}, /answered not_sent/],
      ["no lookup", undefined, {}, /no conclusive channel receipt/],
      ["a lookup that failed for good", { status: "unresolved", error: "gone" }, {}, /gone/],
      [
        "a receipt that cannot prove a cron delivery",
        {
          status: "sent",
          receipt: createMessageReceiptFromOutboundResults({
            results: [{ messageId: "platform-1" }],
          }),
        },
        { cronRunReceipt: cronReceipt },
        /did not confirm the complete delivery/,
      ],
    ])("holds the original content and attachments for %s", async (_, answer, extra, reason) => {
      if (answer) {
        reconcileWith(answer);
      }
      const payloads = seedLegacy("legacy-held", "unknown_after_send", extra);
      expect((await migrate()).result).toEqual({ moved: 0, skipped: 1, remaining: 0 });
      await expectHeldWithContent("legacy-held", payloads, reason);
    });

    it("asks again after a retryable lookup, within the limit and across restarts", async () => {
      const id = "legacy-retried-lookup";
      const lookup = reconcileWith({
        status: "unresolved",
        retryable: true,
        error: "history unavailable",
      });
      // Its one send attempt must not use up a lookup.
      const payloads = seedLegacy(id, "send_attempt_started", { attemptCount: 1 });
      let now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        for (let asked = 1; asked <= 5; asked++) {
          expect((await migrate()).result.remaining).toBe(1);
          expect(lookup).toHaveBeenCalledTimes(asked);
          expect(readLegacy(id)).toMatchObject({
            status: "pending",
            entry: {
              payloads,
              retryCount: asked,
              lastError: expect.stringContaining("history unavailable"),
            },
          });
          expect(owner.settle).not.toHaveBeenCalled();
          // An immediate second run waits for the backoff.
          expect((await migrate()).result).toEqual({ moved: 0, skipped: 1, remaining: 1 });
          expect(lookup).toHaveBeenCalledTimes(asked);
          now += 601_000;
        }
        expect((await migrate()).result.remaining).toBe(0);
        expect(lookup).toHaveBeenCalledTimes(6);
        now += 601_000;
        await migrate();
        expect(lookup).toHaveBeenCalledTimes(6);
      } finally {
        clock.mockRestore();
      }
      await expectHeldWithContent(id, payloads, /history unavailable/);
    });

    it("keeps the row pending when its owner cannot be told, then holds it", async () => {
      const id = "legacy-owner-locked";
      const payloads = seedLegacy(id, "unknown_after_send");
      owner.settle.mockRejectedValueOnce(new Error("agent database locked"));
      expect((await migrate()).result.remaining).toBe(1);
      expect(readLegacy(id)).toMatchObject({ status: "pending", entry: { payloads } });
      owner.settle.mockClear();
      expect((await migrate()).result.remaining).toBe(0);
      await expectHeldWithContent(id, payloads, /no conclusive channel receipt/);
    });

    it.each([
      {
        name: "before any send",
        recoveryState: undefined,
        outcome: "failed",
        settlement: { rejectionError: "delivery preparation was interrupted before any send" },
        reason: /^delivery preparation was interrupted before any send$/,
      },
      {
        name: "for a resend by an older build",
        recoveryState: "send_attempt_started",
        outcome: "unknown",
        settlement: { platformSendStarted: true },
        reason: /^uncertain platform send: preparation for a resend was interrupted$/,
      },
    ] as const)(
      "holds the original when its preparation was interrupted $name",
      async ({ recoveryState, outcome, settlement, reason }) => {
        const id = "legacy-interrupted";
        const { finished } = captureFinished();
        const lookup = reconcileWith({ status: "not_sent" });
        const payloads: ReplyPayload[] = [{ ...attachment, mediaUrl: source }, { text: "second" }];
        writeLegacy(OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME, {
          ...legacy,
          id,
          payloads,
          recoveryState,
          legacyPreparationState: "modifiers_started",
        } as LegacyQueuedDelivery);
        const rewrite = vi.fn(async () => ({ content: "rewritten by a modifier" }));
        const hooks = createEmptyPluginRegistry();
        addTestHook({
          registry: hooks,
          pluginId: "modifier",
          hookName: "message_sending",
          handler: rewrite,
        });
        const first = await migrate(createHookRunner(hooks));
        expect(first.result).toEqual({ moved: 0, skipped: 1, remaining: 0 });
        expect((await migrate(createHookRunner(hooks))).result.skipped).toBe(0);
        const { deliver } = await recover();
        await recover(deliver);
        await pruneExpiredDeliveryQueueTombstones(tmpDir());
        await pruneOrphanedDeliveryQueueMedia({ stateDir: tmpDir() });
        await closeStateDatabaseForTest();
        expect(deliver).not.toHaveBeenCalled();
        expect(rewrite).not.toHaveBeenCalled();
        expect(lookup).not.toHaveBeenCalled();
        const held = readLegacy(id);
        expect(held).toMatchObject({
          queueName: OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
          status: "held",
          entry: {
            ...route,
            payloads,
            lastError: expect.stringMatching(reason),
            unresolvedAt: expect.any(Number),
          },
        });
        expect(held?.entry.recoveryState).toBe(
          outcome === "unknown" ? "unknown_after_send" : undefined,
        );
        expect(await fs.readFile(source, "utf8")).toBe("legacy attachment");
        expect(owner.settle).toHaveBeenCalledExactlyOnceWith(completion, settlement, tmpDir());
        expect(finished).toEqual(payloads.map((_, index) => auditOf(id, index, { outcome })));
      },
    );

    it.each([
      { attachment: "passes", stop: "released its lease" },
      { attachment: "fails", stop: "released its lease" },
      { attachment: "passes", stop: "left its lease to run out" },
    ])(
      "holds the original when the owner was told unknown but no hold was written (attachment $attachment the media check, $stop)",
      async ({ attachment: check, stop }) => {
        const id = "legacy-owner-told-then-stopped";
        const { finished } = captureFinished();
        const content = check === "passes" ? pixel : Buffer.from("legacy attachment");
        await fs.writeFile(source, content);
        const payloads = seedLegacy(id, "send_attempt_started");
        reconcileWith({ status: "unresolved", error: "history gone" }, { status: "not_sent" });
        // The owner's record is written, then the process stops before the hold.
        let leased: LegacyQueuedDelivery | undefined;
        owner.settle.mockImplementationOnce(async () => {
          owner.state = "unknown";
          leased = readLegacy(id)?.entry;
          throw new Error("process stopped");
        });
        expect((await migrate()).result.remaining).toBe(1);
        setActivePluginRegistry(
          createTestRegistry([
            {
              pluginId: route.channel,
              source: "test",
              plugin: createOutboundTestPlugin({
                id: route.channel,
                outbound: {
                  deliveryMode: "direct",
                  sendText: async () => ({ channel: route.channel, messageId: "unused" }),
                },
              }),
            },
          ]),
        );
        const rewrite = vi.fn(async () => ({ content: "rewritten by a modifier" }));
        const hooks = createEmptyPluginRegistry();
        addTestHook({
          registry: hooks,
          pluginId: "modifier",
          hookName: "message_sending",
          handler: rewrite,
        });
        const hookRunner = createHookRunner(hooks);
        const deliver = vi.fn<DeliverFn>(async () => [
          { channel: route.channel, messageId: "again" },
        ]);
        let now = Date.now();
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
        try {
          if (stop === "left its lease to run out") {
            assert(leased);
            writeLegacy(OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME, leased);
            expect((await migrate(hookRunner)).result).toEqual({
              moved: 0,
              skipped: 1,
              remaining: 1,
            });
            expect(readLegacy(id)).toMatchObject({ status: "pending", entry: { payloads } });
            now += 5 * 60_000 + 1;
          }
          const expectHeldOnce = async () => {
            expect((await migrate(hookRunner)).result.remaining).toBe(0);
            await recover(deliver);
            expect(deliver).not.toHaveBeenCalled();
            expect(rewrite).not.toHaveBeenCalled();
            expect(owner.state).toBe("unknown");
            expect(owner.settle).toHaveBeenCalledOnce();
            expect(readLegacy(id)).toMatchObject({
              queueName: OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
              status: "held",
              entry: {
                payloads,
                recoveryState: "unknown_after_send",
                lastError: expect.stringContaining("delivery owner reports unknown"),
                unresolvedAt: expect.any(Number),
              },
            });
            expect(await fs.readFile(source)).toEqual(content);
            expect(finished).toEqual(
              payloads.map((_, index) => auditOf(id, index, { outcome: "unknown" })),
            );
          };
          await expectHeldOnce();
          await expectHeldOnce();
        } finally {
          clock.mockRestore();
        }
      },
    );

    it("keeps a row pending and unprepared while its owner cannot be read", async () => {
      const id = "legacy-owner-unreadable";
      const payloads = seedLegacy(id, "send_attempt_started");
      const lookup = reconcileWith({ status: "not_sent" });
      owner.read.mockRejectedValueOnce(new Error("agent database locked"));
      expect((await migrate()).result).toEqual({ moved: 0, skipped: 1, remaining: 1 });
      expect(lookup).not.toHaveBeenCalled();
      expect(readLegacy(id)).toMatchObject({
        queueName: OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
        status: "pending",
        entry: { payloads },
      });
      expect(readLegacy(id)?.entry).not.toHaveProperty("legacyPreparationOwnerId");
      owner.state = "unknown";
      expect((await migrate()).result.remaining).toBe(0);
      expect(readLegacy(id)).toMatchObject({ status: "held", entry: { payloads } });
      expect(owner.settle).not.toHaveBeenCalled();
    });

    it("completes a row whose receipt is stored even if its owner already says unknown", async () => {
      const id = "legacy-sent-owner-unknown";
      reconcileWith({
        status: "sent",
        receipt: createMessageReceiptFromOutboundResults({
          results: [{ messageId: "platform-1" }],
        }),
      });
      seedLegacy(id, "unknown_after_send", { payloads: [{ text: "one" }] });
      expect((await migrate()).result.moved).toBe(1);
      owner.state = "unknown";
      resolveAdapter.mockReturnValue({
        durableFinal: {
          admitDeferredDelivery: () => ({ status: "permanent_rejection", reason: "blocked" }),
        },
      });
      const { finished } = captureFinished();
      const { deliver, summary } = await recover();
      expect(summary.recovered).toBe(1);
      expect(deliver).not.toHaveBeenCalled();
      expect(readLegacy(id)).toBeUndefined();
      expect(finished).toEqual([auditOf(id, 0, { outcome: "sent", messageId: "platform-1" })]);
    });
  });
});
