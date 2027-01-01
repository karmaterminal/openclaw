import { expect, it, vi } from "vitest";
import { seedDeliveryQueueEntry } from "../infra/delivery-queue-sqlite.test-support.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { createDiagnosticLogRecordCapture } from "../logging/test-helpers/diagnostic-log-capture.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { startGatewayServer } from "./server.js";
import { connectGatewayClient, disconnectGatewayClient } from "./test-helpers.e2e.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";
import { acquireGatewayE2ePortBlock } from "./test-helpers.listener.js";

it("reports the total once per start, a hold made during that start included", async () => {
  const claim = await acquireGatewayE2ePortBlock();
  const state = await createOpenClawTestState({
    label: "held-deliveries",
    env: {
      ...KERNEL_TEST_ENV,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      // Delivery recovery runs in the full Gateway only.
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
    },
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
  const startAndReadHealth = async (expectedLines: number) => {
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
        // The line follows the first recovery pass, which readiness does not wait for.
        await vi.waitFor(async () => expect(await readLines()).toHaveLength(expectedLines), 30_000);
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
    // The first start finds an empty state folder.
    expect((await startAndReadHealth(0)).deliveryQueues?.held).toEqual({ state: "ok", count: 0 });
    expect(await readLines()).toEqual([]);

    const enqueuedAt = Date.now() - 3 * 24 * 60 * 60_000;
    const seed = (id: string, status: "held" | "pending", entry: Record<string, unknown>) =>
      seedDeliveryQueueEntry({
        queueName: status === "held" ? "outbound-legacy-preparing-v1" : "outbound-prepared-v1",
        status,
        entry: {
          id,
          enqueuedAt,
          retryCount: 0,
          channel: "matrix",
          to: "!private-recipient:example",
          ...entry,
        } as never,
      });
    // An earlier process stopped while it sent this one. Only recovery can find that out.
    seed("private-uncertain-row", "pending", {
      attemptCount: 1,
      recoveryState: "unknown_after_send",
      payloads: [],
      preparedBatch: {
        schemaVersion: 1,
        sourcePayloadCount: 1,
        entries: [{ status: "accepted", sourceIndex: 0, payload: { text: "private text" } }],
      },
    });
    for (const [index, total] of [1, 2, 2].entries()) {
      expect((await startAndReadHealth(index + 1)).deliveryQueues?.held).toEqual({
        state: "ok",
        count: total,
        oldestQueuedAt: enqueuedAt,
      });
      const lines = await readLines();
      expect(lines).toHaveLength(index + 1);
      expect(lines.at(-1)).toContain(`held deliveries: ${total}, not sent again automatically`);
      expect(lines.at(-1)).toContain("oldest queued 3d ago");
      expect(lines.join("\n")).not.toMatch(/private|matrix/);
      if (index === 0) {
        seed("private-row-id", "held", { payloads: [{ text: "private text" }] });
      }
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
