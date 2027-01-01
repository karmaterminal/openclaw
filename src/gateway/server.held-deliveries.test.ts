import { expect, it } from "vitest";
import { seedDeliveryQueueEntry } from "../infra/delivery-queue-sqlite.test-support.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { createDiagnosticLogRecordCapture } from "../logging/test-helpers/diagnostic-log-capture.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { startGatewayServer } from "./server.js";
import { connectGatewayClient, disconnectGatewayClient } from "./test-helpers.e2e.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";
import { acquireGatewayE2ePortBlock } from "./test-helpers.listener.js";

it("reports an old hold at every start, and still says so when nothing new is held", async () => {
  const claim = await acquireGatewayE2ePortBlock();
  const state = await createOpenClawTestState({
    label: "held-deliveries",
    env: { ...KERNEL_TEST_ENV, OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
  });
  const auth = { mode: "token" as const, token: "synthetic-held-deliveries" };
  const logs = createDiagnosticLogRecordCapture();
  setLoggerOverride({ level: "warn", consoleLevel: "silent" });
  const readLines = async () => {
    await logs.flush();
    return logs.records
      .flatMap((record) => [record.message, ...Object.values(record.attributes ?? {})])
      .filter((value): value is string => typeof value === "string")
      .filter((value) => value.includes("held deliveries"));
  };
  const startAndReadHealth = async () => {
    const server = await startGatewayServer(claim.port, {
      bind: "loopback",
      auth,
      controlUiEnabled: false,
    });
    try {
      const client = await connectGatewayClient({
        url: `ws://127.0.0.1:${claim.port}`,
        token: auth.token,
        scopes: ["operator.read"],
      });
      try {
        return await client.request<{ deliveryQueues?: { held?: unknown } }>("health", {
          probe: true,
        });
      } finally {
        await disconnectGatewayClient(client);
      }
    } finally {
      await server.close();
    }
  };
  try {
    await state.writeConfig({
      gateway: { port: claim.port, auth, controlUi: { enabled: false }, reload: { mode: "off" } },
      agents: { defaults: { workspace: state.workspaceDir } },
    });
    openOpenClawStateDatabase();
    expect((await startAndReadHealth()).deliveryQueues?.held).toEqual({ state: "ok", count: 0 });
    expect(await readLines()).toEqual([]);

    const enqueuedAt = Date.now() - 3 * 24 * 60 * 60_000;
    seedDeliveryQueueEntry({
      queueName: "outbound-legacy-preparing-v1",
      entry: {
        id: "private-row-id",
        enqueuedAt,
        retryCount: 0,
        channel: "matrix",
        to: "!private-recipient:example",
        payloads: [{ text: "private text" }],
      } as never,
      status: "held",
    });
    for (const start of [1, 2]) {
      expect((await startAndReadHealth()).deliveryQueues?.held).toEqual({
        state: "ok",
        count: 1,
        oldestQueuedAt: enqueuedAt,
      });
      const lines = await readLines();
      expect(lines).toHaveLength(start);
      expect(lines.at(-1)).toContain("held deliveries: 1, not sent again automatically");
      expect(lines.at(-1)).toContain("oldest queued 3d ago");
      expect(lines.join("\n")).not.toMatch(/private|matrix/);
    }
  } finally {
    logs.cleanup();
    setLoggerOverride(null);
    resetLogger();
    await closeStateDatabaseForTest();
    await state.cleanup();
    await claim.release();
  }
}, 180_000);
