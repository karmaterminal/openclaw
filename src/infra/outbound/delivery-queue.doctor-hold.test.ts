import fs from "node:fs/promises";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import {
  afterAll,
  afterEach,
  assert,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { onTrustedMessageAuditEvent } from "../../audit/message-audit-events.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { beginDoctorMaintenance } from "../../commands/doctor-maintenance.js";
import { migrateDoctorDeliveryQueues } from "../../commands/doctor-outbound-delivery.js";
import {
  getConversationDeliveryOperation,
  markConversationDeliveryQueued,
} from "../../config/sessions/conversation-delivery-store.js";
import { loadSessionEntry, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { installPostgresStateFixture } from "../../state/openclaw-state-db.postgres-fixture.test-support.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { withEngineStoreAdmission } from "../database-engine/admission-scope.js";
import { resetDatabaseEngineSelectionForTest } from "../database-engine/context.test-support.js";
import { upsertDeliveryQueueEntryInDatabase } from "../delivery-queue-sqlite.kernel.js";
import * as workerStore from "../delivery-queue-worker-store.js";
import { drainSystemEvents, resetSystemEventsForTest } from "../system-events.js";
import { deliverOutboundPayloadsInternal } from "./deliver.js";
import { settleDurableDelivery, settlePendingFinalDelivery } from "./delivery-completion.js";
import {
  LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
  OUTBOUND_DELIVERY_QUEUE_NAME,
  OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
} from "./delivery-queue-media-staging.js";
import { recoverPendingDeliveries, type DeliverFn } from "./delivery-queue-recovery.js";
import { enqueueDelivery, type LegacyQueuedDelivery } from "./delivery-queue-storage.js";
import {
  createPendingFinalFixture,
  createQueueMedia,
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
  prepareConversationDelivery,
} from "./delivery-queue.test-helpers.js";
import { countHeldDeliveries, listHeldDeliveries } from "./held-deliveries.js";

const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const PLUGIN = "doctor-hold-fixture";
const sessionKey = "agent:main:main";
const interrupted = "delivery preparation was interrupted before any send";
const line = `Your previous reply was not delivered: ${interrupted}`;
const ownerKinds = ["pending final", "conversation"] as const;
type OwnerKind = (typeof ownerKinds)[number];
type OwnerResult = "delivered" | "unknown" | "failed";

const rows = {
  ordinary: { queue: LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME, fields: { attemptCount: 0 } },
  started: {
    queue: LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
    fields: {
      attemptCount: 1,
      platformSendStartedAt: 200,
      recoveryState: "send_attempt_started",
    },
  },
  interrupted: {
    queue: OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
    fields: { attemptCount: 0, legacyPreparationState: "modifiers_started" },
  },
} as const;
type RowKind = keyof typeof rows;

function withDatabase<T>(stateDir: string, run: (database: OpenClawStateDatabase) => T): T {
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  return withEngineStoreAdmission(() => run(openOpenClawStateDatabase({ env })));
}

// The migration runs as Doctor runs it: under its maintenance lock, with session databases closed.
describe("old deliveries that belong to a session, through the real Doctor", () => {
  const { tmpDir } = installDeliveryQueueTmpDirHooks();
  const connection: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
  if (typeof connection === "string") {
    beforeAll(() => installPostgresStateFixture(connection, "doctor_hold_1735"));
    afterAll(async () => {
      await closeStateDatabaseForTest();
      resetDatabaseEngineSelectionForTest();
    });
  }
  let answer: object | undefined;
  let source = "";
  let cfg: Parameters<typeof migrateDoctorDeliveryQueues>[0]["cfg"] = {};

  beforeEach(async () => {
    resetSystemEventsForTest();
    answer = undefined;
    vi.stubEnv("OPENCLAW_STATE_DIR", tmpDir());
    vi.stubGlobal("doctorHoldFixtureAnswer", () => answer);
    source = await createQueueMedia(tmpDir(), "000000000071", "legacy attachment");
    await fs.writeFile(source, pixel);
    const directory = path.join(tmpDir(), "plugin");
    await fs.mkdir(directory);
    await fs.writeFile(
      path.join(directory, "openclaw.plugin.json"),
      JSON.stringify({ id: PLUGIN, channels: ["matrix"], configSchema: { type: "object" } }),
    );
    const file = path.join(directory, "index.cjs");
    await fs.writeFile(
      file,
      `module.exports = { id: ${JSON.stringify(PLUGIN)}, register(api) {
  const unexpected = async () => { throw new Error("unexpected send"); };
  api.registerChannel({ plugin: {
    id: "matrix", meta: { id: "matrix", label: "Fixture", selectionLabel: "Fixture", docsPath: "/fixture", blurb: "Synthetic" },
    capabilities: { chatTypes: ["direct"] }, config: { listAccountIds: () => ["default"], resolveAccount: () => ({}) },
    outbound: { deliveryMode: "direct", sendText: unexpected, sendMedia: unexpected },
    message: { send: { text: unexpected, media: unexpected }, durableFinal: {
      capabilities: { text: true, reconcileUnknownSend: true },
      reconcileUnknownSend: async () => globalThis.doctorHoldFixtureAnswer() ?? { status: "unresolved", error: "history has a gap" },
    } },
  } });
} };`,
    );
    cfg = {
      plugins: {
        allow: [PLUGIN],
        entries: { [PLUGIN]: { enabled: true } },
        load: { paths: [file] },
        slots: { memory: "none" },
      },
      channels: { matrix: { enabled: true } },
    } as typeof cfg;
    await fs.writeFile(path.join(tmpDir(), "openclaw.json"), JSON.stringify(cfg));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDatabases();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  async function closeDatabases() {
    await closeOpenClawAgentDatabasesAsync(tmpDir());
    await closeStateDatabaseForTest();
  }

  async function seedOwner(kind: OwnerKind, result?: OwnerResult) {
    const storePath = path.join(tmpDir(), "agents", "main", "sessions", "sessions.json");
    const env = { ...process.env, OPENCLAW_STATE_DIR: tmpDir() };
    const scope = { agentId: "main", storePath, env };
    const id = `owner-${kind.replace(" ", "-")}`;
    const conversation =
      kind === "conversation"
        ? await prepareConversationDelivery(scope, id, "synthetic", "route")
        : undefined;
    const final = createPendingFinalFixture(storePath, id, sessionKey, { state: "queued" });
    if (conversation) {
      await markConversationDeliveryQueued(scope, id, "row");
    } else {
      await replaceSessionEntry({ sessionKey, storePath }, final.entry);
    }
    const completion = conversation?.deliveryCompletion ?? final.completion;
    if (result) {
      await settleDurableDelivery(
        completion,
        result === "delivered"
          ? { result: { channel: "matrix", messageId: "arrived-before" } }
          : result === "unknown"
            ? { platformSendStarted: true }
            : { rejectionError: "the channel refused it" },
        tmpDir(),
      );
      resetSystemEventsForTest();
    }
    return {
      completion,
      failed: conversation ? "rejected" : "suppressed",
      delivered: conversation ? "sent" : "delivered",
      // Only a pending final tells its session.
      lines: conversation ? [] : [line],
      state: async () =>
        conversation
          ? (await getConversationDeliveryOperation(scope, id))?.status
          : withEngineStoreAdmission(() => loadSessionEntry({ sessionKey, storePath }))
              ?.pendingFinalDelivery?.deliveries?.[0]?.state,
    };
  }

  function seedRow(
    kind: RowKind,
    completion?: LegacyQueuedDelivery["deliveryCompletion"],
    id: string = kind,
  ): ReplyPayload[] {
    const payloads: ReplyPayload[] = [
      { text: `synthetic ${kind}`, mediaUrl: source },
      { text: "second part" },
    ];
    const entry = {
      id,
      enqueuedAt: Date.now() - 3 * 24 * 60 * 60_000,
      retryCount: 0,
      channel: "matrix",
      to: "!synthetic:example",
      payloads,
      deliveryCompletion: completion,
      ...rows[kind].fields,
    } as LegacyQueuedDelivery;
    withDatabase(tmpDir(), (database) =>
      runOpenClawStateWriteTransaction(
        () => upsertDeliveryQueueEntryInDatabase({ queueName: rows[kind].queue, entry }, database),
        { env: { ...process.env, OPENCLAW_STATE_DIR: tmpDir() }, database },
        { operationLabel: "seed a legacy delivery in test" },
      ),
    );
    return payloads;
  }

  async function seedUnmarked(
    origin: string,
    completion: LegacyQueuedDelivery["deliveryCompletion"],
  ): Promise<string> {
    if (origin === "moved by Doctor") {
      seedRow("ordinary", completion);
      await doctor();
      return "ordinary";
    }
    onTestFinished(resetPluginRuntimeStateForTest);
    const plugin = createOutboundTestPlugin({
      id: "matrix",
      outbound: { deliveryMode: "direct" },
    });
    setActivePluginRegistry(createTestRegistry([{ pluginId: "matrix", source: "test", plugin }]));
    return enqueueDelivery(
      {
        channel: "matrix",
        to: "!synthetic:example",
        payloads: [{ text: "synthetic ordinary" }, { text: "second part" }],
        deliveryCompletion: completion,
      },
      tmpDir(),
    );
  }

  function readRows() {
    return withDatabase(tmpDir(), ({ db }) =>
      // SAFETY: The selected columns are all NOT NULL text.
      (
        db
          .prepare(
            "SELECT id, queue_name, status, entry_json FROM delivery_queue_entries ORDER BY id, queue_name",
          )
          .all() as { id: string; queue_name: string; status: string; entry_json: string }[]
      ).map((row) => ({
        id: row.id,
        queue: row.queue_name,
        status: row.status,
        json: row.entry_json,
        entry: JSON.parse(row.entry_json) as Partial<LegacyQueuedDelivery> & {
          unresolvedOwner?: string;
        },
      })),
    );
  }
  const readRow = (id: string) => {
    const found = readRows().filter((row) => row.id === id && row.queue !== "outbound");
    expect(found).toHaveLength(1);
    assert(found[0]);
    return found[0];
  };

  async function doctor() {
    await closeDatabases();
    const env = {
      ...process.env,
      HOME: tmpDir(),
      OPENCLAW_HOME: tmpDir(),
      OPENCLAW_STATE_DIR: tmpDir(),
      OPENCLAW_CONFIG_PATH: path.join(tmpDir(), "openclaw.json"),
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    };
    return withEnvAsync(env, async () => {
      const maintenance = await beginDoctorMaintenance({
        options: { repair: true, nonInteractive: true },
        root: null,
        runtime: { log() {}, error() {}, exit() {} },
      });
      assert(maintenance);
      try {
        return await maintenance.run(() =>
          migrateDoctorDeliveryQueues({ cfg, stateDir: tmpDir(), env: process.env }),
        );
      } finally {
        await maintenance.release();
      }
    });
  }

  async function gatewayRecovery() {
    const log = createRecoveryLog();
    const sent: string[] = [];
    const deliver = vi.fn<DeliverFn>(async (params) => {
      sent.push(...params.payloads.map(({ text }) => text ?? ""));
      await params.onPlatformSendStart?.({});
      return params.payloads.map((_, index) => ({ channel: "matrix", messageId: `sent-${index}` }));
    });
    const summary = await recoverPendingDeliveries({ cfg: {}, log, deliver, stateDir: tmpDir() });
    return { log, sent, summary };
  }

  /** The Gateway has the owner's result, then cannot write it to the row. */
  function failNext(operation: "deliveryQueue.replaceHeldEntry" | "deliveryQueue.completeHeld") {
    const execute = workerStore.executeDeliveryQueueOperation;
    let failures = 0;
    vi.spyOn(workerStore, "executeDeliveryQueueOperation").mockImplementation((async (
      ...args: Parameters<typeof execute>
    ) => {
      if (failures === 0 && args[2].type === operation) {
        failures += 1;
        throw new Error("disk full");
      }
      return execute(...args);
    }) as typeof execute);
    return () => failures;
  }

  const held = (payloads: ReplyPayload[]) => ({
    queue: OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
    status: "held",
    entry: { payloads },
  });

  it("counts and lists old and new holds after a later start, and changes no row", async () => {
    const postgres = typeof connection === "string";
    const anchor = resolveOpenClawStateSqlitePath(process.env);
    const missing = postgres
      ? `No OpenClaw store found at ${anchor} (PostgreSQL schema prefix doctor_hold_1735).`
      : `No OpenClaw store found at ${anchor}.`;
    await expect(countHeldDeliveries()).rejects.toThrow(missing);
    await expect(listHeldDeliveries(100)).rejects.toThrow(missing);
    withDatabase(tmpDir(), () => undefined);
    expect(await countHeldDeliveries()).toEqual({ count: 0 });
    expect(await listHeldDeliveries(100)).toEqual({
      store: postgres
        ? {
            engine: "postgres",
            path: anchor,
            schema: expect.stringMatching(/^doctor_hold_1735_state_[0-9a-f]{16}$/),
          }
        : { engine: "sqlite", path: anchor },
      total: 0,
      deliveries: [],
    });
    seedRow("interrupted");
    await doctor();
    expect(await countHeldDeliveries()).toMatchObject({ count: 1 });
    const owner = await seedOwner("pending final", "unknown");
    const current = await seedUnmarked("in the current queue", owner.completion);
    expect((await gatewayRecovery()).summary).toMatchObject({ held: 1 });
    await closeDatabases();
    expect((await gatewayRecovery()).summary).toMatchObject({ held: 0 });

    const before = readRows();
    await closeDatabases();
    const queuedAt = Math.min(...before.map((row) => row.entry.enqueuedAt ?? Infinity));
    expect(await countHeldDeliveries()).toEqual({ count: 2, oldestQueuedAt: queuedAt });
    const { total, deliveries } = await listHeldDeliveries(100);
    expect(total).toBe(2);
    expect(deliveries).toEqual([
      expect.objectContaining({
        id: "interrupted",
        queue: OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
        channel: "matrix",
        reason: expect.stringContaining(interrupted),
        heldAt: expect.any(Number),
        attempts: 0,
        payloadCount: 2,
        attachmentCount: 1,
      }),
      expect.objectContaining({
        id: current,
        queue: OUTBOUND_DELIVERY_QUEUE_NAME,
        channel: "matrix",
        sessionKey,
        reason: expect.stringContaining("delivery owner reports unknown"),
        heldAt: expect.any(Number),
        payloadCount: 2,
        attachmentCount: 0,
      }),
    ]);
    expect(JSON.stringify(deliveries)).not.toMatch(/synthetic|second part|!synthetic:example/);
    expect((await listHeldDeliveries(1)).deliveries).toHaveLength(1);
    expect(readRows()).toEqual(before);
  });

  describe.each(ownerKinds)("owned by a %s", (ownerKind) => {
    it("moves an ordinary row, and the Gateway sends it once", async () => {
      const owner = await seedOwner(ownerKind);
      seedRow("ordinary", owner.completion);
      const report = await doctor();
      expect(report.warnings).toEqual([]);
      expect(report.changes).toEqual([
        "Prepared 1 legacy outbound deliveries for current queue recovery",
      ]);
      expect(report.warnings).toEqual([]);
      expect(readRow("ordinary")).toMatchObject({
        queue: "outbound-prepared-v1",
        status: "pending",
      });
      expect(await owner.state()).toBe("queued");
      expect((await gatewayRecovery()).sent).toEqual(["synthetic ordinary", "second part"]);
      expect((await gatewayRecovery()).sent).toEqual([]);
      expect(await owner.state()).toBe(owner.delivered);
    });

    it.each(["moved by Doctor", "in the current queue"])(
      "holds an unmarked row whose owner already says unknown (%s)",
      async (origin) => {
        const owner = await seedOwner(ownerKind, "unknown");
        const id = await seedUnmarked(origin, owner.completion);
        expect(readRow(id)).toMatchObject({
          queue: OUTBOUND_DELIVERY_QUEUE_NAME,
          status: "pending",
        });
        expect(readRow(id).entry).not.toHaveProperty("recoveryState");
        const first = await gatewayRecovery();
        expect(first.sent).toEqual([]);
        expect(first.summary).toMatchObject({ held: 1, recovered: 0, failed: 0 });
        expect(await owner.state()).toBe("unknown");
        expect(readRow(id)).toMatchObject({
          queue: OUTBOUND_DELIVERY_QUEUE_NAME,
          status: "held",
          entry: { lastError: expect.stringContaining("delivery owner reports unknown") },
        });
        expect(readRow(id).json).toContain("synthetic ordinary");
        expect(readRow(id).json).toContain("second part");
        await closeDatabases();
        expect((await gatewayRecovery()).sent).toEqual([]);
        expect(readRow(id).status).toBe("held");
        expect(await owner.state()).toBe("unknown");
        expect(drainSystemEvents(sessionKey)).toEqual([]);
      },
    );

    it.each(["moved by Doctor", "in the current queue"])(
      "finishes an unmarked row without a send when its owner knows it arrived (%s)",
      async (origin) => {
        const owner = await seedOwner(ownerKind, "delivered");
        const id = await seedUnmarked(origin, owner.completion);
        expect((await gatewayRecovery()).sent).toEqual([]);
        expect(readRows().filter((row) => row.id === id && row.status !== "completed")).toEqual([]);
        expect(await owner.state()).toBe(owner.delivered);
      },
    );

    it("refuses to reuse a row whose owner knows its send is uncertain", async () => {
      const owner = await seedOwner(ownerKind, "unknown");
      assert(owner.completion);
      const id = await seedUnmarked("in the current queue", owner.completion);
      const sent: string[] = [];
      const plugin = createOutboundTestPlugin({
        id: "matrix",
        outbound: {
          deliveryMode: "direct",
          sendText: async ({ text }) => {
            sent.push(text);
            return { channel: "matrix", messageId: "again" };
          },
        },
      });
      setActivePluginRegistry(createTestRegistry([{ pluginId: "matrix", source: "test", plugin }]));
      const before = readRow(id);
      const outcome = await deliverOutboundPayloadsInternal({
        cfg: {},
        channel: "matrix",
        to: "!synthetic:example",
        payloads: [{ text: "synthetic ordinary" }, { text: "second part" }],
        deliveryIntentId: id,
        reusePendingDeliveryIntent: true,
        deliveryCompletion: owner.completion,
        deliveryQueueStateDir: tmpDir(),
        queuePolicy: "required",
      }).then(
        () => "accepted",
        (error: unknown) => String(error),
      );
      expect({ sent, row: readRows().find((row) => row.id === id) }).toEqual({
        sent: [],
        row: before,
      });
      expect(outcome).toContain("earlier send is uncertain");
      expect(await owner.state()).toBe("unknown");
    });

    it("keeps a confirmed send confirmed, and the Gateway tells the owner", async () => {
      const owner = await seedOwner(ownerKind);
      seedRow("started", owner.completion);
      answer = {
        status: "sent",
        messageId: "arrived",
        receipt: {
          primaryPlatformMessageId: "arrived",
          platformMessageIds: ["arrived"],
          parts: [],
          sentAt: 1,
        },
      };
      expect((await doctor()).warnings).toEqual([]);
      expect(readRow("started")).toMatchObject({
        queue: "outbound-prepared-v1",
        status: "pending",
      });
      expect(await owner.state()).toBe("queued");
      const { sent, summary } = await gatewayRecovery();
      expect(sent).toEqual([]);
      expect(summary).toMatchObject({ recovered: 1, failed: 0 });
      expect(await owner.state()).toBe(owner.delivered);
      expect(readRows().filter(({ status }) => status === "held" || status === "pending")).toEqual(
        [],
      );
    });

    it("keeps a row for another lookup when the channel asks for one", async () => {
      const owner = await seedOwner(ownerKind);
      const payloads = seedRow("started", owner.completion);
      answer = { status: "unresolved", error: "rate limited", retryable: true };
      await doctor();
      expect(readRow("started")).toMatchObject({ status: "pending", entry: { payloads } });
      expect(readRow("started").entry.unresolvedOwner).toBeUndefined();
    });

    it.each([
      {
        kind: "started",
        reason: "uncertain platform send: reconciliation unresolved: history has a gap",
      },
      { kind: "interrupted", reason: interrupted },
    ] as const)(
      "holds a row whose $kind step ended without an answer, then the Gateway tells the owner",
      async ({ kind, reason }) => {
        const owner = await seedOwner(ownerKind);
        const payloads = seedRow(kind, owner.completion);
        const report = await doctor();
        expect(report.warnings).toEqual([]);
        expect(await owner.state()).toBe("queued");
        expect(readRow(kind)).toMatchObject(held(payloads));
        expect(readRow(kind).entry).toMatchObject({ lastError: reason });
        const before = readRows();
        await doctor();
        expect(readRows()).toEqual(before);

        const first = await gatewayRecovery();
        expect(first.sent).toEqual([]);
        expect(first.summary).toMatchObject({ held: 0, failed: 0, recovered: 0 });
        expect(await owner.state()).toBe(kind === "started" ? "unknown" : owner.failed);
        expect(drainSystemEvents(sessionKey)).toEqual(kind === "started" ? [] : owner.lines);
        expect(readRow(kind)).toMatchObject(held(payloads));
        expect(readRow(kind).entry).toMatchObject({ lastError: reason });
        expect(readRow(kind).json).not.toContain("unresolvedOwner");
        const told = readRows().map(({ json }) => json);
        await closeDatabases();
        expect((await gatewayRecovery()).sent).toEqual([]);
        await doctor();
        expect(readRows().map(({ json }) => json)).toEqual(told);
        expect(drainSystemEvents(sessionKey)).toEqual([]);
        expect(await fs.readFile(source)).toEqual(pixel);
      },
    );

    it.each([
      { kind: "started", result: "delivered" },
      { kind: "started", result: "unknown" },
      { kind: "started", result: "failed" },
      { kind: "interrupted", result: "delivered" },
      { kind: "interrupted", result: "unknown" },
      { kind: "interrupted", result: "failed" },
    ] as const)(
      "leaves an owner that already says $result alone ($kind row)",
      async ({ kind, result }) => {
        const owner = await seedOwner(ownerKind, result);
        const state = await owner.state();
        const payloads = seedRow(kind, owner.completion);
        await doctor();
        expect(readRow(kind).status).toBe("held");
        expect((await gatewayRecovery()).sent).toEqual([]);
        expect(await owner.state()).toBe(state);
        expect(readRow(kind).json).not.toContain("unresolvedOwner");
        if (result === "delivered") {
          expect(readRow(kind).status).toBe("completed");
        } else {
          expect(readRow(kind)).toMatchObject(held(payloads));
        }
        // OPEN: an interrupted row repeats the failure to a session whose owner already had it.
        expect(drainSystemEvents(sessionKey)).toEqual(
          kind === "interrupted" && result === "failed" ? owner.lines : [],
        );
      },
    );

    it("audits a delivery that the owner knows arrived only as sent", async () => {
      const owner = await seedOwner(ownerKind, "delivered");
      seedRow("started", owner.completion);
      await doctor();
      const outcomes: string[] = [];
      const unsubscribe = onTrustedMessageAuditEvent((event) => {
        if (event.action === "message.outbound.finished") {
          outcomes.push(event.outcome);
        }
      });
      try {
        const failures = failNext("deliveryQueue.completeHeld");
        await gatewayRecovery();
        expect(failures()).toBe(1);
        expect(readRow("started").status).toBe("held");
        expect(outcomes).toEqual([]);
        await gatewayRecovery();
        expect(readRow("started").status).toBe("completed");
        expect(outcomes).toEqual(["sent", "sent"]);
      } finally {
        unsubscribe();
      }
    });

    it.each([
      { stop: "the same Gateway", read: true, repeats: true },
      { stop: "the same Gateway", read: false, repeats: false },
      { stop: "a restarted Gateway", read: true, repeats: true },
      { stop: "a restarted Gateway", read: false, repeats: false },
    ])(
      "tells the owner again after a failed clear in $stop (line read before: $read, seen twice: $repeats)",
      async ({ stop, read, repeats }) => {
        const owner = await seedOwner(ownerKind);
        const payloads = seedRow("interrupted", owner.completion);
        await doctor();
        const failures = failNext("deliveryQueue.replaceHeldEntry");
        const first = await gatewayRecovery();
        expect(failures()).toBe(1);
        expect(first.sent).toEqual([]);
        expect(first.log.warn).toHaveBeenCalledWith(expect.stringContaining("disk full"));
        expect(await owner.state()).toBe(owner.failed);
        expect(readRow("interrupted")).toMatchObject(held(payloads));
        expect(readRow("interrupted").json).toContain("unresolvedOwner");
        const seen = read ? drainSystemEvents(sessionKey) : [];
        if (stop === "a restarted Gateway") {
          resetSystemEventsForTest();
          await closeDatabases();
        }
        expect((await gatewayRecovery()).sent).toEqual([]);
        seen.push(...drainSystemEvents(sessionKey));
        // OPEN: the line lives in memory, so nothing records that the session read it.
        expect(seen).toEqual(repeats ? [...owner.lines, ...owner.lines] : owner.lines);
        expect(await owner.state()).toBe(owner.failed);
        expect(readRow("interrupted")).toMatchObject(held(payloads));
        expect(readRow("interrupted").json).not.toContain("unresolvedOwner");
        await gatewayRecovery();
        expect(drainSystemEvents(sessionKey)).toEqual([]);
      },
    );
  });

  it.each(["moved by Doctor", "in the current queue"])(
    "sends an unmarked row once after its final was proven unsent (%s)",
    async (origin) => {
      const owner = await seedOwner("pending final", "unknown");
      assert(owner.completion.kind === "pending-final");
      await settlePendingFinalDelivery(owner.completion, "prepared", ["queued", "unknown"]);
      await seedUnmarked(origin, owner.completion);
      expect((await gatewayRecovery()).sent).toEqual(["synthetic ordinary", "second part"]);
      expect((await gatewayRecovery()).sent).toEqual([]);
      expect(await owner.state()).toBe("delivered");
    },
  );

  it("reports how many rows it held, why and how old, and names none of them", async () => {
    seedRow("started", undefined, "row-a");
    seedRow("started", undefined, "row-b");
    seedRow("interrupted", undefined, "row-c");
    const report = await doctor();
    expect(report.notices).toEqual([
      "Held 3 legacy outbound deliveries (send may have arrived: 2, preparation interrupted before any send: 1; oldest queued 3d ago). They are kept with their content and never sent again.",
    ]);
    expect(JSON.stringify(report)).not.toMatch(/synthetic|row-|history/);
  });

  it("reports zero held rows after it saw only ordinary ones, and nothing without old rows", async () => {
    seedRow("ordinary");
    expect((await doctor()).notices).toEqual(["Held 0 legacy outbound deliveries."]);
    expect((await doctor()).notices).toBeUndefined();
  });
});
