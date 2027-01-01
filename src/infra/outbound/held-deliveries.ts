import { executeExistingOpenClawStateRead } from "../../state/openclaw-state-db-readonly.js";
import { getDatabaseEngineInput } from "../database-engine/context.js";
import {
  captureDeliveryQueueStateContext,
  type DeliveryQueueStateContext,
} from "../delivery-queue-state-context.js";
import type {
  HeldDelivery,
  HeldDeliveryBacklog,
  HeldDeliveryStore,
} from "./held-deliveries.types.js";

function source(context: DeliveryQueueStateContext = captureDeliveryQueueStateContext()) {
  const { workerContext } = context;
  const path = workerContext.admission.databasePath;
  return {
    path,
    read: [
      { path, env: workerContext.environment },
      { context: workerContext, current: true },
    ] as const,
  };
}

function missingStore(path: string): Error {
  const prefix = getDatabaseEngineInput("state")?.schemaPrefix;
  return new Error(
    `No OpenClaw store found at ${path}${prefix === undefined ? "" : ` (PostgreSQL schema prefix ${prefix})`}. Held deliveries were not counted. Check OPENCLAW_STATE_DIR.`,
  );
}

/** Counts every held delivery, whichever start or Doctor run held it. */
export async function countHeldDeliveries(
  context?: DeliveryQueueStateContext,
): Promise<HeldDeliveryBacklog> {
  const { path, read } = source(context);
  const reply = await executeExistingOpenClawStateRead(
    read[0],
    { type: "heldDeliveries.count", input: null },
    read[1],
  );
  if (!reply) {
    throw missingStore(path);
  }
  return reply.backlog;
}

export async function listHeldDeliveries(
  limit: number,
): Promise<{ store: HeldDeliveryStore; total: number; deliveries: HeldDelivery[] }> {
  const { path, read } = source();
  const reply = await executeExistingOpenClawStateRead(
    read[0],
    { type: "heldDeliveries.list", input: { limit } },
    read[1],
  );
  if (!reply) {
    throw missingStore(path);
  }
  return {
    store:
      reply.schema === undefined
        ? { engine: "sqlite", path }
        : { engine: "postgres", path, schema: reply.schema },
    total: reply.total,
    deliveries: reply.deliveries,
  };
}
