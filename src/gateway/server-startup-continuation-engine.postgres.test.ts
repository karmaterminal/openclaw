import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createContinuationRecord,
  listContinuationRecords,
  newContinuationRecordId,
} from "../auto-reply/continuation/custody/custody-store.js";
import { captureContinuationQueueContext } from "../auto-reply/continuation/queue-context.js";
import { getRuntimeConfig } from "../config/config.js";
import {
  mixedAgentConnection,
  mixedAgentPairs,
  useMixedAgentPair,
} from "../infra/database-engine/mixed-agent.conformance.test-support.js";
import {
  enqueueSessionDelivery,
  loadPendingSessionDeliveries,
} from "../infra/session-delivery-queue-storage.js";
import { resetLogger } from "../logging/logger.js";
import { getFreePort } from "../test-utils/ports.js";
import { gatewayStartupOptions } from "./server-startup.test-support.js";

describe.skipIf(!mixedAgentConnection)("continuation turned on in the config", () => {
  afterEach(() => resetLogger());

  for (const { stateEngine, agentEngine } of mixedAgentPairs) {
    describe(`${stateEngine} state, ${agentEngine} agent`, () => {
      const pair = useMixedAgentPair(stateEngine, agentEngine);

      it("starts the Gateway, with continuation only where both stores are PostgreSQL", async () => {
        const isOn = stateEngine === "postgres" && agentEngine === "postgres";
        for (const name of ["CANVAS_HOST", "CHANNELS", "CRON", "GMAIL_WATCHER", "PROVIDERS"]) {
          vi.stubEnv(`OPENCLAW_SKIP_${name}`, "1");
        }
        vi.stubEnv("OPENCLAW_SKIP_BROWSER_CONTROL_SERVER", "1");
        vi.stubEnv("OPENCLAW_TEST_MINIMAL_GATEWAY", "0");
        vi.stubEnv("OPENCLAW_TEST_FILE_LOG", "1");
        const port = await getFreePort();
        const options = gatewayStartupOptions("continuation-engine-token");
        const configPath = process.env.OPENCLAW_CONFIG_PATH!;
        const logPath = path.join(pair.root, "gateway.log");
        fs.writeFileSync(
          configPath,
          JSON.stringify({
            ...JSON.parse(fs.readFileSync(configPath, "utf8")),
            gateway: { auth: options.auth, controlUi: { enabled: false }, port },
            logging: { level: "info", file: logPath },
            agents: { defaults: { continuation: { enabled: true } } },
          }),
        );
        // Left by an earlier build: a waiting delegate, and one already handed to the delivery queue.
        const old = Date.now() - 30 * 24 * 60 * 60 * 1000;
        const ownerSessionKey = "agent:main:old";
        await createContinuationRecord({
          recordId: newContinuationRecordId(),
          kind: "delegate",
          ownerSessionKey,
          status: "queued",
          createdAt: old,
          stateJson: "{}",
        });
        await enqueueSessionDelivery(
          {
            kind: "postCompactionDelegate",
            sessionKey: ownerSessionKey,
            task: "old task",
            createdAt: old,
            firstArmedAt: old,
            childRunId: "continuation:old-record:1",
          },
          captureContinuationQueueContext(),
        );
        const readOld = async () => ({
          records: await listContinuationRecords({ ownerSessionKey }),
          deliveries: await loadPendingSessionDeliveries(captureContinuationQueueContext()),
        });
        const before = await readOld();
        expect(before.records).toHaveLength(1);
        expect(before.deliveries).toHaveLength(1);
        const { startGatewayServer } = await import("./server.js");
        const server = await startGatewayServer(port, { ...options, sidecarStartup: "start" });
        try {
          await vi.waitFor(
            async () => {
              const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
              expect([ready.status, await ready.text()]).toEqual([200, expect.any(String)]);
            },
            { timeout: 20_000, interval: 200 },
          );
          expect(getRuntimeConfig().agents?.defaults?.continuation?.enabled).toBe(isOn);
          if (isOn) {
            await vi.waitFor(
              async () => {
                const after = await readOld();
                expect(after.records[0]?.status).toBe("failed");
                expect(after.deliveries).not.toEqual(before.deliveries);
              },
              { timeout: 20_000, interval: 200 },
            );
          } else {
            // Recovery runs 1.4 s after the start; give it well over the time it takes above.
            await sleep(6_000);
            expect(await readOld()).toEqual(before);
          }
          await vi.waitFor(() =>
            expect(fs.readFileSync(logPath, "utf8")).toContain("http server listening"),
          );
        } finally {
          await server.close({ reason: "continuation engine test complete" });
        }
        const lines = fs.readFileSync(logPath, "utf8").split("\n");
        expect(lines.filter((line) => line.includes("continuation: turned on"))).toHaveLength(
          isOn ? 0 : 1,
        );
        // What the person wrote stays in their file.
        const saved = JSON.parse(fs.readFileSync(configPath, "utf8"));
        expect(saved.agents.defaults.continuation.enabled).toBe(true);
      });
    });
  }
});
