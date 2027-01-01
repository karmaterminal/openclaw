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
import type {
  HeldDelivery,
  HeldDeliveryBacklog,
  HeldDeliveryDetail,
  HeldDeliveryInventory,
  HeldDeliveryListItem,
  HeldDeliveryPart,
} from "./held-deliveries.types.js";
import { describeHeldDeliveryReason } from "./held-delivery-reason.js";
import {
  HELD_DELIVERY_CLOSED_STATUS,
  HELD_DELIVERY_ROW_COLUMNS,
  heldDeliveryRevision,
  heldRowNumber,
  parseHeldDeliveryEntry as parseEntry,
  readHeldDeliveryClosure,
  readHeldDeliveryPayloads as readPayloads,
  type HeldDeliveryRow,
} from "./held-delivery-record.js";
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

const text = (...values: unknown[]): string | undefined =>
  values.find((value): value is string => typeof value === "string" && value.trim() !== "");

function payloadMedia(payload: Record<string, unknown>): string[] {
  const urls = Array.isArray(payload.mediaUrls)
    ? payload.mediaUrls.filter((url): url is string => typeof url === "string")
    : [];
  return [text(payload.mediaUrl), ...urls].filter((url): url is string => url !== undefined);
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
    return {
      id: row.id,
      queue: row.queue_name,
      channel: text(row.channel, entry.channel),
      accountId: text(row.account_id, entry.accountId),
      agentId: text(session?.agentId, generation?.agentId, owner?.agentId),
      sessionKey: text(row.session_key, session?.key, generation?.sessionKey, owner?.sessionKey),
      queuedAt: row.enqueued_at,
      heldAt: typeof entry.unresolvedAt === "number" ? entry.unresolvedAt : undefined,
      reason: describeHeldDeliveryReason(text(row.last_error, entry.lastError)),
      attempts:
        typeof entry.attemptCount === "number" ? Math.max(entry.attemptCount, attempts) : attempts,
      payloadCount: payloads?.length,
      attachmentCount: payloads?.reduce((total, payload) => total + countAttachments(payload), 0),
    };
  });
}

const heldAt = (entry: Record<string, unknown>) =>
  typeof entry.unresolvedAt === "number" ? entry.unresolvedAt : undefined;

function listItem(
  row: Pick<HeldDeliveryRow, "queue_name" | "id" | "channel" | "account_id" | "last_error"> & {
    enqueued_at: unknown;
  },
  entry: Record<string, unknown>,
): HeldDeliveryListItem {
  const payloads = readPayloads(entry);
  return {
    id: row.id,
    queue: row.queue_name,
    channel: text(row.channel, entry.channel),
    accountId: text(row.account_id, entry.accountId),
    queuedAt: heldRowNumber(row.enqueued_at) ?? 0,
    heldAt: heldAt(entry),
    reason: describeHeldDeliveryReason(text(row.last_error, entry.lastError)),
    payloadCount: payloads?.length,
    attachmentCount: payloads?.reduce((total, payload) => total + countAttachments(payload), 0),
  };
}

function inventoryHeld(
  database: EngineConnection,
  input: { limit: number; channel?: string; accountId?: string },
): HeldDeliveryInventory & { oldestQueuedAt?: number } {
  const held = executeSqliteQuerySync(
    database,
    heldRows(database).select([
      "queue_name",
      "id",
      "channel",
      "account_id",
      "last_error",
      "enqueued_at",
      "entry_json",
    ]),
  )
    .rows.map((row) => {
      const entry = parseEntry(row.entry_json);
      return {
        item: listItem(row, entry),
        media: (readPayloads(entry) ?? []).flatMap(payloadMedia),
      };
    })
    .filter(
      ({ item }) =>
        (input.channel === undefined || item.channel === input.channel) &&
        (input.accountId === undefined || item.accountId === input.accountId),
    )
    .toSorted(
      (a, b) =>
        (a.item.heldAt ?? a.item.queuedAt) - (b.item.heldAt ?? b.item.queuedAt) ||
        a.item.queuedAt - b.item.queuedAt ||
        a.item.queue.localeCompare(b.item.queue) ||
        a.item.id.localeCompare(b.item.id),
    );
  const heldTimes = held.flatMap(({ item }) => (item.heldAt === undefined ? [] : [item.heldAt]));
  return {
    total: held.length,
    ...(heldTimes.length > 0 ? { oldestHeldAt: Math.min(...heldTimes) } : {}),
    ...(held.length > 0
      ? { oldestQueuedAt: Math.min(...held.map(({ item }) => item.queuedAt)) }
      : {}),
    deliveries: held.slice(0, input.limit).map(({ item }) => item),
    mediaSources: [...new Set(held.flatMap(({ media }) => media))],
  };
}

function readStatus(database: EngineConnection, queueName: string, id: string) {
  return executeSqliteQueryTakeFirstSync(
    database,
    getNodeSqliteKysely<DeliveryQueueDatabase>(database)
      .selectFrom("delivery_queue_entries")
      .select("status")
      .where("queue_name", "=", queueName)
      .where("id", "=", id),
  )?.status;
}

function readParts(entry: Record<string, unknown>): HeldDeliveryPart[] | undefined {
  const batch = asNullableRecord(entry.preparedBatch);
  const indexed = Array.isArray(batch?.entries)
    ? batch.entries.flatMap((item) => {
        const prepared = asNullableRecord(item);
        return prepared?.status === "accepted"
          ? [{ index: Number(prepared.sourceIndex), payload: asNullableRecord(prepared.payload) }]
          : [];
      })
    : Array.isArray(entry.payloads)
      ? entry.payloads.map((payload, index) => ({ index, payload: asNullableRecord(payload) }))
      : undefined;
  const confirmed = asNullableRecord(entry.confirmedPayloadIds);
  return indexed?.map(({ index, payload }) => {
    const body = payload ?? {};
    const part: HeldDeliveryPart = {
      index,
      media: payloadMedia(body),
      otherFields: Object.keys(body)
        .filter((key) => key !== "text" && key !== "mediaUrl" && key !== "mediaUrls")
        .toSorted(),
    };
    if (typeof body.text === "string") {
      part.text = body.text;
    }
    const ids = confirmed?.[String(index)];
    const messageIds = Array.isArray(ids)
      ? ids.filter((id): id is string => typeof id === "string")
      : [];
    if (messageIds.length > 0) {
      part.messageIds = messageIds;
    }
    return part;
  });
}

function detail(database: EngineConnection, row: HeldDeliveryRow): HeldDeliveryDetail {
  const entry = parseEntry(row.entry_json);
  const session = asNullableRecord(entry.session);
  const generation = asNullableRecord(entry.sessionGeneration);
  const owner = asNullableRecord(entry.deliveryCompletion);
  const closure = readHeldDeliveryClosure(entry);
  const resent =
    closure?.kind === "resent"
      ? closure
      : closure?.kind === "deleted" && closure.previous?.kind === "resent"
        ? closure.previous
        : undefined;
  const legacy = asNullableRecord(entry.legacyUnknownSendReconciliation);
  const retries = heldRowNumber(row.retry_count) ?? 0;
  const threadId = entry.threadId;
  const lastError = text(row.last_error, entry.lastError);
  const lastAttemptAt = heldRowNumber(row.last_attempt_at) ?? heldRowNumber(entry.lastAttemptAt);
  const sendStartedAt =
    heldRowNumber(row.platform_send_started_at) ?? heldRowNumber(entry.platformSendStartedAt);
  const parts = readParts(entry);
  return {
    id: row.id,
    queue: row.queue_name,
    status: row.status === "held" ? "held" : "closed",
    revision: heldDeliveryRevision(row),
    channel: text(row.channel, entry.channel),
    accountId: text(row.account_id, entry.accountId),
    target: text(row.target, entry.to),
    ...(typeof threadId === "string" || typeof threadId === "number"
      ? { threadId: String(threadId) }
      : {}),
    agentId: text(session?.agentId, generation?.agentId, owner?.agentId),
    sessionKey: text(row.session_key, session?.key, generation?.sessionKey, owner?.sessionKey),
    queuedAt: heldRowNumber(row.enqueued_at) ?? 0,
    heldAt: heldAt(entry),
    reason: describeHeldDeliveryReason(lastError),
    ...(lastError ? { lastError } : {}),
    attempts:
      typeof entry.attemptCount === "number" ? Math.max(entry.attemptCount, retries) : retries,
    ...(lastAttemptAt === null ? {} : { lastAttemptAt }),
    ...(sendStartedAt === null ? {} : { sendStartedAt }),
    ...(entry.unresolvedOwner !== undefined
      ? { owing: "owner" as const }
      : entry.unresolvedAudit !== undefined
        ? { owing: "audit" as const }
        : {}),
    ...(parts ? { parts } : {}),
    ...(legacy?.status === "sent"
      ? {
          legacyReceipt: {
            ...(typeof legacy.messageId === "string" ? { messageId: legacy.messageId } : {}),
            ...(legacy.receipt === undefined ? {} : { receipt: legacy.receipt }),
          },
        }
      : {}),
    ...(closure ? { closure } : {}),
    ...(resent
      ? {
          resend: {
            queue: resent.resendQueue,
            id: resent.resendId,
            status: readStatus(database, resent.resendQueue, resent.resendId),
          },
        }
      : {}),
  };
}

function showHeld(database: EngineConnection, input: { id: string; queue?: string }) {
  const queues = HELD_QUEUE_NAMES.filter(
    (name) => input.queue === undefined || name === input.queue,
  );
  if (queues.length === 0) {
    return [];
  }
  return executeSqliteQuerySync(
    database,
    getNodeSqliteKysely<DeliveryQueueDatabase>(database)
      .selectFrom("delivery_queue_entries")
      .select(HELD_DELIVERY_ROW_COLUMNS)
      .where("queue_name", "in", queues)
      .where("id", "=", input.id)
      .where("status", "in", ["held", HELD_DELIVERY_CLOSED_STATUS])
      .orderBy("queue_name", "asc"),
  ).rows.map((row) => detail(database, row));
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
  "heldDeliveries.inventory": (
    input: { limit: number; channel?: string; accountId?: string },
    database,
  ) => ({
    type: "heldDeliveries.inventory" as const,
    schema: readSchema(database),
    ...inventoryHeld(database, input),
  }),
  "heldDeliveries.show": (input: { id: string; queue?: string }, database) => ({
    type: "heldDeliveries.show" as const,
    schema: readSchema(database),
    matches: showHeld(database, input),
  }),
  "heldDeliveries.status": (input: { queue: string; id: string }, database) => ({
    type: "heldDeliveries.status" as const,
    status: readStatus(database, input.queue, input.id),
  }),
} satisfies WorkerOperationHandlers<EngineConnection>;
