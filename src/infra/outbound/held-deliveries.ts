import { executeExistingOpenClawStateRead } from "../../state/openclaw-state-db-readonly.js";
import { getDatabaseEngineInput } from "../database-engine/context.js";
import {
  captureDeliveryQueueStateContext,
  type DeliveryQueueStateContext,
} from "../delivery-queue-state-context.js";
import { measureSpoolArtifacts } from "./delivery-queue-media-spool.js";
import type {
  HeldDelivery,
  HeldDeliveryBacklog,
  HeldDeliveryDetail,
  HeldDeliveryInventory,
  HeldDeliveryStore,
} from "./held-deliveries.types.js";

function source(context: DeliveryQueueStateContext = captureDeliveryQueueStateContext()) {
  const { workerContext } = context;
  const path = workerContext.admission.databasePath;
  return {
    path,
    stateDir: context.stateDir,
    read: [
      { path, env: workerContext.environment },
      { context: workerContext, current: true },
    ] as const,
  };
}

function missingStore(path: string, outcome = "Held deliveries were not counted."): Error {
  const prefix = getDatabaseEngineInput("state")?.schemaPrefix;
  return new Error(
    `No OpenClaw store found at ${path}${prefix === undefined ? "" : ` (PostgreSQL schema prefix ${prefix})`}. ${outcome} Check OPENCLAW_STATE_DIR.`,
  );
}

function storeOf(path: string, schema: string | undefined): HeldDeliveryStore {
  return schema === undefined ? { engine: "sqlite", path } : { engine: "postgres", path, schema };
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
  return { store: storeOf(path, reply.schema), total: reply.total, deliveries: reply.deliveries };
}

export async function readHeldDeliveryInventory(
  input: { limit: number; channel?: string; accountId?: string },
  context?: DeliveryQueueStateContext,
): Promise<
  Omit<HeldDeliveryInventory, "mediaSources"> & {
    store: HeldDeliveryStore;
    oldestQueuedAt?: number;
    keptAttachments: { files: number; bytes: number };
  }
> {
  const { path: databasePath, stateDir, read } = source(context);
  const reply = await executeExistingOpenClawStateRead(
    read[0],
    { type: "heldDeliveries.inventory", input },
    read[1],
  );
  if (!reply) {
    throw missingStore(databasePath);
  }
  const { type: _type, schema, mediaSources, ...inventory } = reply;
  return {
    store: storeOf(databasePath, schema),
    ...inventory,
    keptAttachments: await measureSpoolArtifacts(mediaSources, stateDir),
  };
}

export async function readHeldDeliveryDetails(
  input: { id: string; queue?: string },
  context?: DeliveryQueueStateContext,
): Promise<{ store: HeldDeliveryStore; matches: HeldDeliveryDetail[] }> {
  const { path: databasePath, read } = source(context);
  const reply = await executeExistingOpenClawStateRead(
    read[0],
    { type: "heldDeliveries.show", input },
    read[1],
  );
  if (!reply) {
    throw missingStore(databasePath, "No held delivery was read.");
  }
  return { store: storeOf(databasePath, reply.schema), matches: reply.matches };
}

export async function readDeliveryQueueRowStatus(
  input: { queue: string; id: string },
  context?: DeliveryQueueStateContext,
): Promise<string | undefined> {
  const { path: databasePath, read } = source(context);
  const reply = await executeExistingOpenClawStateRead(
    read[0],
    { type: "heldDeliveries.status", input },
    read[1],
  );
  if (!reply) {
    throw missingStore(databasePath, "No delivery status was read.");
  }
  return reply.status;
}
