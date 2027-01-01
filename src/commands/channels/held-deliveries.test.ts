import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seedDeliveryQueueEntry } from "../../infra/delivery-queue-sqlite.test-support.js";
import { countHeldDeliveries } from "../../infra/outbound/held-deliveries.js";
import { defaultRuntime } from "../../runtime.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { channelsHeldDeliveriesListCommand } from "./held-deliveries.js";

const stateOptions = { layout: "state-only", prefix: "openclaw-held-deliveries-" } as const;
const databasePath = () => resolveOpenClawStateSqlitePath(process.env);

function seed(id: string, queueName = "outbound-prepared-v1", status: "held" | "pending" = "held") {
  seedDeliveryQueueEntry({
    queueName,
    status,
    entry: {
      id,
      enqueuedAt: 1_000,
      retryCount: 1,
      attemptCount: 2,
      channel: "matrix",
      accountId: "ops",
      to: "!private-room:example",
      session: { key: "agent:main:main", agentId: "main" },
      lastError: "outcome unknown for !private-room:example\u001b[31m",
      unresolvedAt: 2_000,
      preparedBatch: {
        schemaVersion: 1,
        sourcePayloadCount: 2,
        entries: [
          { status: "accepted", payload: { text: "private text", mediaUrl: "/private/file.png" } },
          { status: "suppressed" },
        ],
      },
    } as never,
  });
}

describe("channels held-deliveries list", () => {
  const log = vi.fn();
  const writeJson = vi.fn();
  beforeEach(() => {
    log.mockReset();
    writeJson.mockReset();
    vi.spyOn(defaultRuntime, "log").mockImplementation(log);
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation(writeJson);
  });
  afterEach(() => vi.restoreAllMocks());

  it("lists held outbound rows only, without text or recipient, and writes nothing", async () => {
    await withOpenClawTestState(stateOptions, async () => {
      seed("held-row");
      seed("pending-row", "outbound-prepared-v1", "pending");
      seed("session-row", "session");
      await closeOpenClawStateDatabaseAsync();
      const files = async () =>
        Object.fromEntries(
          await Promise.all(
            (await fs.readdir(path.dirname(databasePath())))
              .filter((name) => !name.endsWith("-shm"))
              .toSorted()
              .map(async (name) => [
                name,
                (await fs.readFile(path.join(path.dirname(databasePath()), name))).toString("hex"),
              ]),
          ),
        ) as Record<string, string>;
      const before = await files();

      await channelsHeldDeliveriesListCommand({ json: true });
      expect(writeJson.mock.calls).toEqual([
        [
          {
            total: 1,
            heldDeliveries: [
              {
                id: "held-row",
                queue: "outbound-prepared-v1",
                channel: "matrix",
                accountId: "ops",
                agentId: "main",
                sessionKey: "agent:main:main",
                queuedAt: 1_000,
                heldAt: 2_000,
                reason: "outcome unknown for [recipient]\u001b[31m",
                attempts: 2,
                payloadCount: 1,
                attachmentCount: 1,
              },
            ],
          },
        ],
      ]);
      await channelsHeldDeliveriesListCommand({});
      const output = log.mock.calls.flat().join("\n");
      expect(output).toContain("held-row: outcome unknown for [recipient]");
      expect(output).toContain("agent=main; session=agent:main:main; attempts=2; payloads=1");
      expect(output).not.toMatch(/private|pending-row|session-row/);
      expect(output).not.toContain("recipient]\u001b");
      // A WAL reader may leave an empty journal beside the store.
      expect(await files()).toEqual({ ...before, "openclaw.sqlite-wal": "" });
    });
  });

  it("says when the limit hides rows", async () => {
    await withOpenClawTestState(stateOptions, async () => {
      seed("first");
      seed("second");
      await channelsHeldDeliveriesListCommand({ limit: "1" });
      expect(log.mock.calls.flat().join("\n")).toContain("Showing 1 of 2.");
      await expect(channelsHeldDeliveriesListCommand({ limit: "0" })).rejects.toThrow("--limit");
    });
  });

  it("reports an empty store and creates no store that is missing", async () => {
    await withOpenClawTestState(stateOptions, async () => {
      await channelsHeldDeliveriesListCommand({});
      expect(log.mock.calls.flat().join("\n")).toContain("No held deliveries.");
      await expect(fs.stat(databasePath())).rejects.toThrow("ENOENT");
      openOpenClawStateDatabase();
      expect(await countHeldDeliveries()).toEqual({ count: 0 });
    });
  });

  it("fails instead of reporting zero when the store cannot be read", async () => {
    await withOpenClawTestState(stateOptions, async () => {
      await fs.mkdir(path.dirname(databasePath()), { recursive: true });
      await fs.writeFile(databasePath(), "this is not a database, only text".repeat(50));
      await expect(channelsHeldDeliveriesListCommand({ json: true })).rejects.toThrow();
      await expect(countHeldDeliveries()).rejects.toThrow();
      expect(writeJson).not.toHaveBeenCalled();
    });
  });
});
