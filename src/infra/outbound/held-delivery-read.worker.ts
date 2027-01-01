import { asNullableRecord } from "../../../packages/normalization-core/src/record-coerce.js";
import type { WorkerOperationHandlers } from "../../state/worker-operation-registry.js";
import type { DeliveryQueueDatabase } from "../delivery-queue-sqlite-bound.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../sql-connection.js";
import { HELD_QUEUE_NAMES } from "./delivery-queue-storage.kernel.js";
import type { HeldDelivery, HeldDeliveryBacklog } from "./held-deliveries.types.js";
import { countOutboundMedia } from "./reply-payload-parts.js";

const heldRows = (database: EngineConnection) =>
  getNodeSqliteKysely<DeliveryQueueDatabase>(database)
    .selectFrom("delivery_queue_entries")
    .where("queue_name", "in", HELD_QUEUE_NAMES)
    .where("status", "=", "held");

function readBacklog(database: EngineConnection): HeldDeliveryBacklog {
  const row = executeSqliteQueryTakeFirstSync(
    database,
    heldRows(database).select(({ fn }) => [
      fn.countAll<number | bigint>().as("count"),
      fn.min("enqueued_at").as("oldest"),
    ]),
  );
  if (!row) {
    throw new Error("Held delivery count returned no row");
  }
  return {
    count: Number(row.count),
    ...(row.oldest == null ? {} : { oldestQueuedAt: row.oldest }),
  };
}

function readSchema(database: EngineConnection): string | undefined {
  if (!isPostgresSqlConnection(database)) {
    return undefined;
  }
  // sqlite-allow-raw: Only PostgreSQL has a schema to name.
  const schema = database.prepare("SELECT current_schema() AS schema").get()?.schema;
  if (typeof schema !== "string") {
    throw new Error("PostgreSQL did not name the schema that was read");
  }
  return schema;
}

function parseEntry(json: string): Record<string, unknown> {
  try {
    return asNullableRecord(JSON.parse(json)) ?? {};
  } catch {
    return {};
  }
}

const text = (...values: unknown[]): string | undefined =>
  values.find((value): value is string => typeof value === "string" && value.trim() !== "");

function readPayloads(entry: Record<string, unknown>): Record<string, unknown>[] | undefined {
  const batch = asNullableRecord(entry.preparedBatch);
  const payloads = Array.isArray(batch?.entries)
    ? batch.entries.flatMap((item) => {
        const prepared = asNullableRecord(item);
        return prepared?.status === "accepted" ? [prepared.payload] : [];
      })
    : entry.payloads;
  return Array.isArray(payloads)
    ? payloads.map((payload) => asNullableRecord(payload) ?? {})
    : undefined;
}

function countAttachments(payload: Record<string, unknown>): number {
  return (
    countOutboundMedia({
      mediaUrl: text(payload.mediaUrl),
      mediaUrls: Array.isArray(payload.mediaUrls)
        ? payload.mediaUrls.filter((url): url is string => typeof url === "string")
        : undefined,
    }) + (Array.isArray(payload.attachments) ? payload.attachments.length : 0)
  );
}

function listHeld(database: EngineConnection, limit: number): HeldDelivery[] {
  return executeSqliteQuerySync(
    database,
    heldRows(database)
      .select([
        "queue_name",
        "id",
        "channel",
        "account_id",
        "session_key",
        "retry_count",
        "last_error",
        "enqueued_at",
        "entry_json",
      ])
      .orderBy("enqueued_at", "asc")
      .orderBy("queue_name", "asc")
      .orderBy("id", "asc")
      .limit(limit),
  ).rows.map((row) => {
    const entry = parseEntry(row.entry_json);
    const session = asNullableRecord(entry.session);
    const generation = asNullableRecord(entry.sessionGeneration);
    const owner = asNullableRecord(entry.deliveryCompletion);
    const payloads = readPayloads(entry);
    const attempts = row.retry_count;
    const reason = text(row.last_error, entry.lastError);
    const recipient = text(entry.to);
    return {
      id: row.id,
      queue: row.queue_name,
      channel: text(row.channel, entry.channel),
      accountId: text(row.account_id, entry.accountId),
      agentId: text(session?.agentId, generation?.agentId, owner?.agentId),
      sessionKey: text(row.session_key, session?.key, generation?.sessionKey, owner?.sessionKey),
      queuedAt: row.enqueued_at,
      heldAt: typeof entry.unresolvedAt === "number" ? entry.unresolvedAt : undefined,
      reason: recipient ? reason?.replaceAll(recipient, "[recipient]") : reason,
      attempts:
        typeof entry.attemptCount === "number" ? Math.max(entry.attemptCount, attempts) : attempts,
      payloadCount: payloads?.length,
      attachmentCount: payloads?.reduce((total, payload) => total + countAttachments(payload), 0),
    };
  });
}

export const heldDeliveryReadOperations = {
  "heldDeliveries.count": (_input: null, database) => ({
    type: "heldDeliveries.count" as const,
    backlog: readBacklog(database),
  }),
  "heldDeliveries.list": ({ limit }: { limit: number }, database) => ({
    type: "heldDeliveries.list" as const,
    schema: readSchema(database),
    total: readBacklog(database).count,
    deliveries: listHeld(database, limit),
  }),
} satisfies WorkerOperationHandlers<EngineConnection>;
