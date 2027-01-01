import { executeExistingOpenClawStateRead } from "../../state/openclaw-state-db-readonly.js";
import {
  captureDeliveryQueueStateContext,
  type DeliveryQueueStateContext,
} from "../delivery-queue-state-context.js";
import type { HeldDelivery, HeldDeliveryBacklog } from "./held-deliveries.types.js";

function source(context: DeliveryQueueStateContext = captureDeliveryQueueStateContext()) {
  const { workerContext } = context;
  return [
    { path: workerContext.admission.databasePath, env: workerContext.environment },
    { context: workerContext, current: true },
  ] as const;
}

/** Counts every held delivery, whichever start or Doctor run held it. */
export async function countHeldDeliveries(
  context?: DeliveryQueueStateContext,
): Promise<HeldDeliveryBacklog> {
  const [options, readOptions] = source(context);
  const reply = await executeExistingOpenClawStateRead(
    options,
    { type: "heldDeliveries.count", input: null },
    readOptions,
  );
  return reply?.backlog ?? { count: 0 };
}

export async function listHeldDeliveries(
  limit: number,
): Promise<{ total: number; deliveries: HeldDelivery[] }> {
  const [options, readOptions] = source();
  const reply = await executeExistingOpenClawStateRead(
    options,
    { type: "heldDeliveries.list", input: { limit } },
    readOptions,
  );
  return { total: reply?.total ?? 0, deliveries: reply?.deliveries ?? [] };
}
