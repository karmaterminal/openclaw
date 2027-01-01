import fs from "node:fs/promises";
import { getEnvironmentData } from "node:worker_threads";
import { afterAll, afterEach, assert, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import { installPostgresStateFixture } from "../../state/openclaw-state-db.postgres-fixture.test-support.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { withEngineStoreAdmission } from "../database-engine/admission-scope.js";
import { resetDatabaseEngineSelectionForTest } from "../database-engine/context.test-support.js";
import { captureDeliveryQueueStateContext } from "../delivery-queue-sqlite.js";
import { deliverOutboundPayloadsInternal } from "./deliver.js";
import { pruneOrphanedDeliveryQueueMedia } from "./delivery-queue-media-spool.js";
import { recoverPendingDeliveries } from "./delivery-queue-recovery.js";
import {
  claimDeliveryPlatformSendAttempt,
  enqueueDelivery,
  holdUnresolvedOutboundDelivery,
  markDeliveryPlatformSendAttemptStarted,
  reserveDeliveryAttempt,
} from "./delivery-queue-storage.js";
import {
  createQueueMedia,
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
} from "./delivery-queue.test-helpers.js";
import { readHeldDeliveryDetails, readHeldDeliveryInventory } from "./held-deliveries.js";
import {
  closeHeldDelivery,
  deleteHeldDelivery,
  recordHeldDeliveryResend,
} from "./held-delivery-actions.js";
import { recordHeldDeliveryResendInDatabase } from "./held-delivery-actions.kernel.js";
import { sendHeldDeliveryResend } from "./held-delivery-resend.js";

const CHANNEL = "matrix";
const TARGET = "!synthetic-recipient:example";
const TEXT = "synthetic held text";
/** A channel error that repeats the message and its recipient. */
const RAW_ERROR = `400: cannot send "${TEXT}" to ${TARGET}`;
const LEAK = /synthetic held text|synthetic-recipient|cannot send/;
const by = "synthetic-reviewer";
const note = "the reader says it arrived";

describe("closing, resending and deleting a held message", () => {
  const { tmpDir } = installDeliveryQueueTmpDirHooks();
  const connection: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
  if (typeof connection === "string") {
    beforeAll(() => installPostgresStateFixture(connection, "held_actions_1738"));
    afterAll(async () => {
      await closeStateDatabaseForTest();
      resetDatabaseEngineSelectionForTest();
    });
  }

  /** What the stand-in channel received. An unclear answer still counts: it may have arrived. */
  let arrivals: string[] = [];
  let unclear = false;
  beforeEach(() => {
    arrivals = [];
    unclear = false;
    const receive = async (text: string, mediaUrl?: string) => {
      arrivals.push(mediaUrl ? `${text} + ${mediaUrl}` : text);
      if (unclear) {
        throw Object.assign(new Error(`read ECONNRESET: ${RAW_ERROR}`), { code: "ECONNRESET" });
      }
      return { channel: CHANNEL, messageId: `arrival-${arrivals.length}` };
    };
    const plugin = createOutboundTestPlugin({
      id: CHANNEL,
      outbound: {
        deliveryMode: "direct",
        sendText: ({ text }) => receive(text),
        sendMedia: ({ text, mediaUrl }) => receive(text, mediaUrl),
      },
    });
    setActivePluginRegistry(createTestRegistry([{ pluginId: CHANNEL, source: "test", plugin }]));
  });
  afterEach(() => setActivePluginRegistry(createTestRegistry([])));

  const context = () => captureDeliveryQueueStateContext(tmpDir());
  const logs: ReturnType<typeof createRecoveryLog>[] = [];
  const newLog = () => {
    const log = createRecoveryLog();
    logs.push(log);
    return log;
  };
  afterEach(() => {
    const lines = logs
      .splice(0)
      .flatMap((log) =>
        [log.info, log.warn, log.error].flatMap((write) => write.mock.calls.flat()),
      );
    expect(lines.join("\n")).not.toMatch(LEAK);
  });

  /** A Gateway start: the databases reopen and delivery recovery runs as it does at startup. */
  async function restart() {
    await closeStateDatabaseForTest();
    await recoverPendingDeliveries(
      { cfg: {}, log: newLog(), deliver: deliverOutboundPayloadsInternal, stateDir: tmpDir() },
      deliverOutboundPayloadsInternal,
      context(),
    );
  }

  /** A send whose outcome was lost. The hold owes its audit until the next recovery records it. */
  async function holdMessage(payloads: ReplyPayload[] = [{ text: TEXT }]) {
    const id = await enqueueDelivery(
      { channel: CHANNEL, to: TARGET, payloads, requiresProducerClaim: true },
      tmpDir(),
    );
    const claim = await claimDeliveryPlatformSendAttempt(id, tmpDir());
    assert(claim);
    await reserveDeliveryAttempt(id, 5, tmpDir(), claim);
    await markDeliveryPlatformSendAttemptStarted(id, tmpDir(), undefined, claim);
    assert(
      await holdUnresolvedOutboundDelivery(
        { id, platformSendAttemptId: claim, owned: true, reason: RAW_ERROR },
        tmpDir(),
        context(),
      ),
    );
    return id;
  }

  async function heldAndRecorded(payloads?: ReplyPayload[]) {
    const id = await holdMessage(payloads);
    await restart();
    return { id, revision: (await show(id)).revision };
  }

  async function show(id: string) {
    const { matches } = await readHeldDeliveryDetails({ id }, context());
    expect(matches).toHaveLength(1);
    return matches[0]!;
  }

  /** What `channels.held.resend` does on the Gateway: save the new message, then send only it. */
  async function resend(id: string, revision: string) {
    const record = await recordHeldDeliveryResend({ id, revision, by }, context());
    if (record.status !== "resent") {
      return { record };
    }
    const resendTarget = { queue: record.closure.resendQueue, id: record.closure.resendId };
    const status = await sendHeldDeliveryResend(
      { cfg: {}, log: newLog(), deliver: deliverOutboundPayloadsInternal, resend: resendTarget },
      deliverOutboundPayloadsInternal,
      context(),
    );
    return { record, status };
  }

  function resentAs(record: Awaited<ReturnType<typeof resend>>["record"]) {
    assert(record.status === "resent", `expected a resend, got ${record.status}`);
    return { resendId: record.closure.resendId, repeated: record.repeated };
  }

  it("acts only on the record that was read, and only once its hold is recorded", async () => {
    const id = await holdMessage();
    const read = await show(id);
    expect(read.owing).toBe("audit");
    const { store } = await readHeldDeliveryInventory({ limit: 1 }, context());
    expect(store.engine).toBe(typeof connection === "string" ? "postgres" : "sqlite");
    const attempts = (revision: string) => [
      async () => (await resend(id, revision)).record,
      () => closeHeldDelivery({ id, revision, by, note }, context()),
      () => deleteHeldDelivery({ id, revision, by }, context()),
    ];
    for (const attempt of attempts(read.revision)) {
      expect(await attempt()).toEqual({ status: "owing" });
    }

    // The next start records the hold, which changes the record after it was read.
    await restart();
    const current = await show(id);
    expect(current.owing).toBeUndefined();
    expect(current.revision).not.toBe(read.revision);
    for (const attempt of attempts(read.revision)) {
      expect(await attempt()).toEqual({ status: "changed", revision: current.revision });
    }
    await restart();
    expect(arrivals).toEqual([]);
    expect(await show(id)).toEqual(current);
  });

  it("sends one new message for two calls at once and for a retry after a lost answer", async () => {
    const { id, revision } = await heldAndRecorded();
    const calls = await Promise.all([resend(id, revision), resend(id, revision)]);
    const [first, second] = calls.map(({ record }) => resentAs(record));
    expect(first!.resendId).not.toBe(id);
    expect([first, second].toSorted((a, b) => Number(a!.repeated) - Number(b!.repeated))).toEqual([
      { resendId: first!.resendId, repeated: false },
      { resendId: first!.resendId, repeated: true },
    ]);
    expect(arrivals).toEqual([TEXT]);

    // The caller never saw the answer and asks again with what it confirmed.
    await closeStateDatabaseForTest();
    const retry = await resend(id, revision);
    expect(resentAs(retry.record)).toEqual({ resendId: first!.resendId, repeated: true });
    expect(retry.status).toBe("completed");
    await restart();
    expect(arrivals).toEqual([TEXT]);
    expect(await show(id)).toMatchObject({
      status: "closed",
      closure: { kind: "resent", by, revision, resendId: first!.resendId },
      resend: { id: first!.resendId, status: "completed" },
    });
  });

  it("leaves the hold as it was when a stop interrupts the resend before it is saved", async () => {
    const { id, revision } = await heldAndRecorded();
    const before = await show(id);
    const env = { ...process.env, OPENCLAW_STATE_DIR: tmpDir() };
    expect(() =>
      withEngineStoreAdmission(() => {
        const database = openOpenClawStateDatabase({ env });
        runOpenClawStateWriteTransaction(
          () => {
            const saved = recordHeldDeliveryResendInDatabase(database, { id, revision, by });
            expect(saved.status).toBe("resent");
            throw new Error("synthetic stop before the commit");
          },
          { env, database },
          { operationLabel: "interrupt a held resend in test" },
        );
      }),
    ).toThrow("synthetic stop before the commit");
    await restart();
    expect(arrivals).toEqual([]);
    expect(await show(id)).toEqual(before);

    expect(resentAs((await resend(id, revision)).record).repeated).toBe(false);
    await restart();
    expect(arrivals).toEqual([TEXT]);
  });

  it("sends a saved resend once at the next start, and a later call finds the same message", async () => {
    const { id, revision } = await heldAndRecorded();
    // The Gateway stops after the new message is saved and before it is sent.
    const saved = resentAs(await recordHeldDeliveryResend({ id, revision, by }, context()));
    expect(arrivals).toEqual([]);
    await restart();
    expect(arrivals).toEqual([TEXT]);

    const again = await resend(id, revision);
    expect(resentAs(again.record)).toEqual({ resendId: saved.resendId, repeated: true });
    await restart();
    expect(arrivals).toEqual([TEXT]);
  });

  it("holds the new message like any other when its outcome is unclear", async () => {
    const { id, revision } = await heldAndRecorded();
    unclear = true;
    const { record, status } = await resend(id, revision);
    const { resendId } = resentAs(record);
    expect(status).toBe("held");
    expect(arrivals).toEqual([TEXT]);
    const inventory = await readHeldDeliveryInventory({ limit: 10 }, context());
    expect(inventory.deliveries.map((held) => held.id)).toEqual([resendId]);
    expect(await show(id)).toMatchObject({ resend: { id: resendId, status: "held" } });

    unclear = false;
    await restart();
    expect((await resend(id, revision)).record).toMatchObject({ status: "resent", repeated: true });
    expect(arrivals).toEqual([TEXT]);
  });

  it.each(["close", "delete"] as const)(
    "sends nothing after %s, also after a restart and recovery",
    async (action) => {
      const { id, revision } = await heldAndRecorded();
      const result =
        action === "close"
          ? await closeHeldDelivery({ id, revision, by, note }, context())
          : await deleteHeldDelivery({ id, revision, by }, context());
      expect(result).toMatchObject({
        status: action === "close" ? "closed" : "deleted",
        repeated: false,
        closure: { by, revision },
      });
      await restart();
      await restart();
      expect(arrivals).toEqual([]);
      expect((await resend(id, revision)).record).toMatchObject({ status: "not-held" });
      expect(arrivals).toEqual([]);

      const after = await show(id);
      expect(after.status).toBe("closed");
      if (action === "close") {
        expect(after).toMatchObject({ closure: { kind: "closed", note }, target: TARGET });
        expect(after.parts?.map((part) => part.text)).toEqual([TEXT]);
      } else {
        expect(after.closure?.kind).toBe("deleted");
        expect(JSON.stringify(after)).not.toMatch(LEAK);
      }
    },
  );

  it.each(["close", "delete"] as const)(
    "keeps an attachment older than a day while held, and releases it on %s",
    async (action) => {
      const media = await createQueueMedia(tmpDir(), "000000001738", "synthetic attachment");
      const { id, revision } = await heldAndRecorded([{ text: TEXT, mediaUrl: media }]);
      const dayOld = new Date(Date.now() - 25 * 60 * 60_000);
      await fs.utimes(media, dayOld, dayOld);
      await pruneOrphanedDeliveryQueueMedia({ stateDir: tmpDir() }, context());
      expect((await fs.stat(media)).size).toBe("synthetic attachment".length);
      expect((await readHeldDeliveryInventory({ limit: 10 }, context())).keptAttachments).toEqual({
        files: 1,
        bytes: "synthetic attachment".length,
      });

      if (action === "close") {
        await closeHeldDelivery({ id, revision, by, note }, context());
      } else {
        await deleteHeldDelivery({ id, revision, by }, context());
      }
      await expect(fs.stat(media)).rejects.toThrow("ENOENT");
      await restart();
      expect(arrivals).toEqual([]);
    },
  );

  it("leaves an attachment to the new message, also when the old record is deleted", async () => {
    const media = await createQueueMedia(tmpDir(), "000000001739", "synthetic attachment");
    const { id, revision } = await heldAndRecorded([{ text: TEXT, mediaUrl: media }]);
    const dayOld = new Date(Date.now() - 25 * 60 * 60_000);
    await fs.utimes(media, dayOld, dayOld);
    resentAs(await recordHeldDeliveryResend({ id, revision, by }, context()));
    await pruneOrphanedDeliveryQueueMedia({ stateDir: tmpDir() }, context());
    const current = await show(id);
    expect(
      await deleteHeldDelivery({ id, revision: current.revision, by }, context()),
    ).toMatchObject({ status: "deleted", closure: { previous: { kind: "resent" } } });
    await pruneOrphanedDeliveryQueueMedia({ stateDir: tmpDir() }, context());
    expect((await fs.stat(media)).size).toBe("synthetic attachment".length);

    await restart();
    expect(arrivals).toEqual([`${TEXT} + ${media}`]);
  });
});
