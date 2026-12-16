import { z } from "zod";
import {
  SessionRecipientAuthoritySchema,
  type SessionRecipientAuthority,
} from "../config/sessions/session-recipient-authority-types.js";
import type {
  WorkerOperationHandlers,
  WorkerWriteOperationContext,
} from "../state/worker-operation-registry.js";
import { sha256Hex } from "./crypto-digest.js";
import {
  bindDeliveryQueueEntry,
  type DeliveryQueueDatabase,
  upsertBoundDeliveryQueueEntryInDatabase,
} from "./delivery-queue-sqlite-bound.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "./kysely-sync.js";
import { SESSION_DELIVERY_QUEUE_NAME } from "./session-delivery-queue.records.js";

type Item = { id: string; sourceSessionKey: string };
const decisionSchema = z.object({
  role: z.literal("operator.admin"),
  actor: z.string().min(1),
  entryId: z.string(),
  at: z.number(),
  action: z.enum(["drop", "release"]),
  destination: SessionRecipientAuthoritySchema.optional(),
  releaseId: z.string().optional(),
});
const disposed = z.object({ decision: decisionSchema });
const storedNotice = z.object({
  kind: z.literal("systemEvent"),
  text: z.string(),
  sessionKey: z.string(),
  idempotencyKey: z.string().startsWith("continuation-spawn-interrupted:"),
});
type Decide = Item & { actor: string } & (
    | { action: "drop" }
    | { action: "release"; destination: SessionRecipientAuthority }
  );

export const heldNoticeOperations = {
  "sessionDelivery.listHeld": ({ sourceSessionKey }: Pick<Item, "sourceSessionKey">, { open }) => {
    const { db } = open();
    return executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<DeliveryQueueDatabase>(db)
        .selectFrom("delivery_queue_entries")
        .select(["id", "entry_json"])
        .where("queue_name", "=", SESSION_DELIVERY_QUEUE_NAME)
        .where("status", "=", "held")
        .where("session_key", "=", sourceSessionKey)
        .orderBy("enqueued_at")
        .orderBy("id"),
    ).rows.map((row) => {
      const notice = storedNotice.parse(JSON.parse(row.entry_json));
      const prefix = "continuation-spawn-interrupted:record:";
      return {
        id: row.id,
        sourceRecordId: notice.idempotencyKey.startsWith(prefix)
          ? notice.idempotencyKey.slice(prefix.length)
          : undefined,
      };
    });
  },
  "sessionDelivery.inspectHeld": ({ id, sourceSessionKey }: Item, { open }) => {
    const { db } = open();
    const query = getNodeSqliteKysely<DeliveryQueueDatabase>(db)
      .selectFrom("delivery_queue_entries")
      .where("queue_name", "=", SESSION_DELIVERY_QUEUE_NAME)
      .where("id", "=", id)
      .where("session_key", "=", sourceSessionKey);
    const item = executeSqliteQueryTakeFirstSync(db, query.select("status"));
    if (item?.status === "held") {
      return { status: "held" } as const;
    }
    if (item?.status !== "notice_disposed") {
      return { status: "not_found" } as const;
    }
    const row = executeSqliteQueryTakeFirstSync(
      db,
      query.select("entry_json").where("status", "=", "notice_disposed"),
    );
    if (!row) {
      return { status: "not_found" } as const;
    }
    return {
      status: "disposed",
      decision: disposed.parse(JSON.parse(row.entry_json)).decision,
    } as const;
  },
  "sessionDelivery.decideHeld": (command: Decide, { writeAdmitted }) =>
    writeAdmitted(
      (database) => {
        const db = database.db;
        const table = getNodeSqliteKysely<DeliveryQueueDatabase>(db);
        const row = executeSqliteQueryTakeFirstSync(
          db,
          table
            .selectFrom("delivery_queue_entries")
            .select(["entry_json", "status"])
            .where("queue_name", "=", SESSION_DELIVERY_QUEUE_NAME)
            .where("id", "=", command.id)
            .where("session_key", "=", command.sourceSessionKey),
        );
        if (row?.status === "notice_disposed") {
          return {
            status: "already_decided",
            decision: disposed.parse(JSON.parse(row.entry_json)).decision,
          } as const;
        }
        if (row?.status !== "held") {
          return { status: "not_held" } as const;
        }
        const notice = storedNotice.parse(JSON.parse(row.entry_json));
        if (notice.sessionKey !== command.sourceSessionKey) {
          throw new Error("Held notice source does not match.");
        }
        const now = Date.now();
        const decision: z.infer<typeof decisionSchema> = {
          entryId: command.id,
          role: "operator.admin",
          actor: command.actor,
          at: now,
          action: command.action,
        };
        if (command.action === "release") {
          const parsed = SessionRecipientAuthoritySchema.safeParse(command.destination);
          const destination = parsed.success ? parsed.data : undefined;
          const target = destination?.noticeTarget;
          if (!target || !destination.noticeOccurrence) {
            throw new Error("A release requires a bound destination.");
          }
          const idempotencyKey = `continuation-spawn-interrupted:admin:${command.id}`;
          decision.releaseId = sha256Hex(idempotencyKey);
          decision.destination = destination;
          const entry = {
            kind: "systemEvent",
            text: notice.text,
            sessionKey: target.sessionKey,
            agentId: target.agentId,
            recipientAuthority: destination,
            awaitPromptAdoption: true,
            id: decision.releaseId,
            idempotencyKey,
            enqueuedAt: now,
            retryCount: 0,
          };
          if (
            !upsertBoundDeliveryQueueEntryInDatabase(
              bindDeliveryQueueEntry(
                {
                  queueName: SESSION_DELIVERY_QUEUE_NAME,
                  entry,
                  insertOnly: true,
                },
                now,
              ),
              database,
            )
          ) {
            throw new Error("Release identity already exists without an admin decision.");
          }
        }
        const result = executeSqliteQuerySync(
          db,
          table
            .updateTable("delivery_queue_entries")
            .set({
              status: "notice_disposed",
              updated_at: now,
              entry_json: JSON.stringify({ originalEntryJson: row.entry_json, decision }),
            })
            .where("queue_name", "=", SESSION_DELIVERY_QUEUE_NAME)
            .where("id", "=", command.id)
            .where("session_key", "=", command.sourceSessionKey)
            .where("status", "=", "held"),
        );
        if (result.numAffectedRows !== 1n) {
          throw new Error("Held notice was no longer eligible for disposition.");
        }
        return { status: "decided", decision } as const;
      },
      { operationLabel: "sessionDelivery.decideHeld" },
    ),
} satisfies WorkerOperationHandlers<WorkerWriteOperationContext>;
