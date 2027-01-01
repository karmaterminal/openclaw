import type { OpenClawStateDatabase } from "../../state/openclaw-state-db-contract.js";
import type { DeliveryQueueDatabase } from "../delivery-queue-sqlite-bound.js";
import { upsertDeliveryQueueEntryOnceAcrossNamespacesInDatabase } from "../delivery-queue-sqlite-namespace.kernel.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../kysely-sync.js";
import { entryMediaSources } from "./delivery-queue-media-staging.kernel.js";
import {
  LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
  OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
  OUTBOUND_DELIVERY_PREPARATION_QUEUE_NAME,
  OUTBOUND_DELIVERY_QUEUE_NAME,
  OUTBOUND_EXECUTABLE_QUEUE_NAMES,
  OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
} from "./delivery-queue-namespaces.js";
import { projectQueuedDeliveryOptions } from "./delivery-queue-projection.js";
import { HELD_QUEUE_NAMES } from "./delivery-queue-storage.kernel.js";
import type { QueuedDelivery } from "./delivery-queue-types.js";
import {
  HELD_DELIVERY_CLOSED_STATUS,
  HELD_DELIVERY_ROW_COLUMNS,
  heldDeliveryOwesRecord,
  heldDeliveryResendId,
  heldDeliveryRevision,
  parseHeldDeliveryEntry,
  readHeldDeliveryClosure,
  type HeldDeliveryClosure,
  type HeldDeliveryRow,
} from "./held-delivery-record.js";
import type { PreparedOutboundBatch } from "./prepared-batch.js";

export type HeldDeliveryLocator = { id: string; queue?: string };
export type HeldDeliveryWriteInput = HeldDeliveryLocator & { revision: string; by: string };

export type HeldDeliveryRefusal =
  | { status: "missing" }
  | { status: "ambiguous"; queues: string[] }
  | { status: "changed"; revision: string }
  | { status: "owing" }
  | { status: "not-held"; closure?: HeldDeliveryClosure };

type ClosureOf<Kind extends HeldDeliveryClosure["kind"]> = Extract<
  HeldDeliveryClosure,
  { kind: Kind }
>;

export type HeldDeliveryEnded<Kind extends HeldDeliveryClosure["kind"]> = {
  status: Kind;
  queue: string;
  id: string;
  closure: ClosureOf<Kind>;
  repeated: boolean;
  mediaSources: string[];
};

export type HeldDeliveryCloseResult = HeldDeliveryRefusal | HeldDeliveryEnded<"closed">;
export type HeldDeliveryDeleteResult = HeldDeliveryRefusal | HeldDeliveryEnded<"deleted">;
export type HeldDeliveryResendRecord =
  | HeldDeliveryRefusal
  | { status: "unavailable" | "confirmed" }
  | (HeldDeliveryEnded<"resent"> & { parts?: number; skippedParts?: number });

const RESEND_CONFLICT_QUEUE_NAMES = [
  ...OUTBOUND_EXECUTABLE_QUEUE_NAMES.filter((name) => name !== OUTBOUND_DELIVERY_QUEUE_NAME),
  OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
  OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
  LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
  OUTBOUND_DELIVERY_PREPARATION_QUEUE_NAME,
];

const queueDb = (database: OpenClawStateDatabase) =>
  getNodeSqliteKysely<DeliveryQueueDatabase>(database.db);

function mediaOf(entry: Record<string, unknown>): string[] {
  try {
    return entryMediaSources(entry);
  } catch {
    return [];
  }
}

type FoundHeldRow = { row: HeldDeliveryRow; entry: Record<string, unknown> };

function findHeldRow(
  database: OpenClawStateDatabase,
  locator: HeldDeliveryLocator,
): FoundHeldRow | HeldDeliveryRefusal {
  const queues = HELD_QUEUE_NAMES.filter(
    (name) => locator.queue === undefined || name === locator.queue,
  );
  if (queues.length === 0) {
    return { status: "missing" };
  }
  const rows = executeSqliteQuerySync(
    database.db,
    queueDb(database)
      .selectFrom("delivery_queue_entries")
      .select(HELD_DELIVERY_ROW_COLUMNS)
      .where("queue_name", "in", queues)
      .where("id", "=", locator.id)
      .where("status", "in", ["held", HELD_DELIVERY_CLOSED_STATUS]),
  ).rows;
  const [row] = rows;
  if (!row) {
    return { status: "missing" };
  }
  if (rows.length > 1) {
    return { status: "ambiguous", queues: rows.map((match) => match.queue_name).toSorted() };
  }
  return { row, entry: parseHeldDeliveryEntry(row.entry_json) };
}

function checkTarget<Kind extends HeldDeliveryClosure["kind"]>(
  found: FoundHeldRow,
  kind: Kind,
  revision: string,
): HeldDeliveryRefusal | HeldDeliveryEnded<Kind> | undefined {
  const { row, entry } = found;
  const closure = readHeldDeliveryClosure(entry);
  if (closure?.kind === kind) {
    return {
      status: kind,
      queue: row.queue_name,
      id: row.id,
      // SAFETY: The kind check above narrows the stored closure to the requested action.
      closure: closure as ClosureOf<Kind>,
      repeated: true,
      mediaSources: mediaOf(entry),
    };
  }
  if (row.status !== "held" && kind !== "deleted") {
    return { status: "not-held", ...(closure ? { closure } : {}) };
  }
  const current = heldDeliveryRevision(row);
  if (current !== revision) {
    return { status: "changed", revision: current };
  }
  return row.status === "held" && heldDeliveryOwesRecord(entry) ? { status: "owing" } : undefined;
}

function endHold(
  database: OpenClawStateDatabase,
  row: HeldDeliveryRow,
  entry: Record<string, unknown>,
  now: number,
  withoutContent?: true,
): void {
  const update = queueDb(database)
    .updateTable("delivery_queue_entries")
    .set({
      status: HELD_DELIVERY_CLOSED_STATUS,
      entry_json: JSON.stringify(entry),
      updated_at: now,
      ...(withoutContent
        ? {
            entry_kind: null,
            session_key: null,
            channel: null,
            target: null,
            account_id: null,
            owner_lineage_id: null,
            retry_count: 0,
            last_attempt_at: null,
            last_error: null,
            failed_at: null,
            platform_send_started_at: null,
            recovery_state: null,
            retention_id_prefix: null,
            retention_max_age_ms: null,
            retention_max_entries: null,
          }
        : {}),
    })
    .where("queue_name", "=", row.queue_name)
    .where("id", "=", row.id)
    .where("status", "=", row.status)
    .where("entry_json", "=", row.entry_json);
  if (executeSqliteQuerySync(database.db, update).numAffectedRows !== 1n) {
    throw new Error(`Held delivery ${row.queue_name}/${row.id} changed while its hold ended`);
  }
}

export function closeHeldDeliveryInDatabase(
  database: OpenClawStateDatabase,
  input: HeldDeliveryWriteInput & { note: string },
  now = Date.now(),
): HeldDeliveryCloseResult {
  const found = findHeldRow(database, input);
  if ("status" in found) {
    return found;
  }
  const checked = checkTarget(found, "closed", input.revision);
  if (checked) {
    return checked;
  }
  const { row, entry } = found;
  const closure: ClosureOf<"closed"> = {
    kind: "closed",
    at: now,
    by: input.by,
    revision: input.revision,
    note: input.note,
  };
  endHold(database, row, { ...entry, heldClosure: closure }, now);
  return {
    status: "closed",
    queue: row.queue_name,
    id: row.id,
    closure,
    repeated: false,
    mediaSources: mediaOf(entry),
  };
}

export function deleteHeldDeliveryInDatabase(
  database: OpenClawStateDatabase,
  input: HeldDeliveryWriteInput,
  now = Date.now(),
): HeldDeliveryDeleteResult {
  const found = findHeldRow(database, input);
  if ("status" in found) {
    return found;
  }
  const checked = checkTarget(found, "deleted", input.revision);
  if (checked) {
    return checked;
  }
  const { row, entry } = found;
  const previous = readHeldDeliveryClosure(entry);
  const closure: ClosureOf<"deleted"> = {
    kind: "deleted",
    at: now,
    by: input.by,
    revision: input.revision,
    ...(previous && previous.kind !== "deleted" ? { previous } : {}),
  };
  const fence = { id: row.id, enqueuedAt: Number(row.enqueued_at), retryCount: 0 };
  endHold(database, row, { ...fence, heldClosure: closure }, now, true);
  return {
    status: "deleted",
    queue: row.queue_name,
    id: row.id,
    closure,
    repeated: false,
    mediaSources: mediaOf(entry),
  };
}

function resendBatch(
  batch: PreparedOutboundBatch,
  confirmed: QueuedDelivery["confirmedPayloadIds"],
): { batch: PreparedOutboundBatch; skipped: number } {
  let skipped = 0;
  const entries = batch.entries.flatMap((entry) => {
    if (entry.status !== "accepted") {
      return [];
    }
    if (confirmed?.[entry.sourceIndex]?.length) {
      skipped += 1;
      return [];
    }
    return [entry];
  });
  entries.forEach((entry, sourceIndex) => {
    entry.sourceIndex = sourceIndex;
  });
  return {
    batch: {
      schemaVersion: batch.schemaVersion,
      sourcePayloadCount: entries.length,
      ...(batch.channelNormalized ? { channelNormalized: true } : {}),
      entries,
    },
    skipped,
  };
}

function buildResendEntry(
  row: HeldDeliveryRow,
  now: number,
):
  | { status: "ready"; entry: QueuedDelivery; skippedParts: number }
  | { status: "unavailable" | "confirmed" } {
  if (!OUTBOUND_EXECUTABLE_QUEUE_NAMES.some((name) => name === row.queue_name)) {
    return { status: "unavailable" };
  }
  // SAFETY: Held rows of the executable outbound queues store the QueuedDelivery they were queued as.
  const held = JSON.parse(row.entry_json) as QueuedDelivery;
  if (
    held.legacyPreparedContentUnavailable === true ||
    !Array.isArray(held.preparedBatch?.entries)
  ) {
    return { status: "unavailable" };
  }
  const { batch, skipped } = resendBatch(held.preparedBatch, held.confirmedPayloadIds);
  if (batch.entries.length === 0) {
    return { status: skipped > 0 ? "confirmed" : "unavailable" };
  }
  const {
    renderedBatchPlan,
    preparedMessageId: _preparedMessageId,
    transcriptProvenance: _transcriptProvenance,
    transcriptDisplayOnly: _transcriptDisplayOnly,
    ...options
  } = projectQueuedDeliveryOptions(held);
  const entry: QueuedDelivery = {
    id: heldDeliveryResendId(row.queue_name, row.id),
    enqueuedAt: now,
    ...options,
    ...(skipped === 0 && renderedBatchPlan ? { renderedBatchPlan } : {}),
    queuePolicy: held.queuePolicy,
    requireUnknownSendReconciliation: held.requireUnknownSendReconciliation,
    preparedBatch: batch,
    reply: held.reply,
    completionRetention: "permanent",
    retainOnFailure: true,
    maxRetries: held.maxRetries,
    retryCount: 0,
    attemptCount: 0,
  };
  return { status: "ready", entry, skippedParts: skipped };
}

export function recordHeldDeliveryResendInDatabase(
  database: OpenClawStateDatabase,
  input: HeldDeliveryWriteInput,
  now = Date.now(),
): HeldDeliveryResendRecord {
  const found = findHeldRow(database, input);
  if ("status" in found) {
    return found;
  }
  const checked = checkTarget(found, "resent", input.revision);
  if (checked) {
    return checked;
  }
  const { row, entry } = found;
  const built = buildResendEntry(row, now);
  if (built.status !== "ready") {
    return built;
  }
  const closure: ClosureOf<"resent"> = {
    kind: "resent",
    at: now,
    by: input.by,
    revision: input.revision,
    resendQueue: OUTBOUND_DELIVERY_QUEUE_NAME,
    resendId: built.entry.id,
  };
  endHold(database, row, { ...entry, heldClosure: closure }, now);
  const created = upsertDeliveryQueueEntryOnceAcrossNamespacesInDatabase(database, {
    queueName: OUTBOUND_DELIVERY_QUEUE_NAME,
    conflictQueueNames: RESEND_CONFLICT_QUEUE_NAMES,
    entry: built.entry,
  });
  if (!created) {
    throw new Error(`The resend of held delivery ${row.id} already has a queue entry`);
  }
  return {
    status: "resent",
    queue: row.queue_name,
    id: row.id,
    closure,
    repeated: false,
    mediaSources: [],
    parts: built.entry.preparedBatch.entries.length,
    skippedParts: built.skippedParts,
  };
}
