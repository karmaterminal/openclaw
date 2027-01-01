import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  captureDeliveryQueueStateContext,
  type DeliveryQueueStateContext,
} from "../delivery-queue-state-context.js";
import {
  drainPendingDeliveriesCore,
  type DeliverFn,
  type RecoveryLogger,
} from "./delivery-queue-recovery.js";
import { readDeliveryQueueRowStatus } from "./held-deliveries.js";

export async function sendHeldDeliveryResend(
  params: {
    cfg: OpenClawConfig;
    log: RecoveryLogger;
    deliver: DeliverFn;
    resend: { queue: string; id: string };
  },
  internalDeliver?: Parameters<typeof drainPendingDeliveriesCore>[1],
  context: DeliveryQueueStateContext = captureDeliveryQueueStateContext(),
): Promise<string | undefined> {
  const { id } = params.resend;
  await drainPendingDeliveriesCore(
    {
      cfg: params.cfg,
      log: params.log,
      deliver: params.deliver,
      drainKey: `held-resend:${id}`,
      logLabel: "Held delivery resend",
      selectEntry: (entry) => ({ match: entry.id === id, bypassBackoff: true }),
    },
    internalDeliver,
    context,
  );
  return await readDeliveryQueueRowStatus(params.resend, context);
}
