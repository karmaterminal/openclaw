import { runOpenClawStateWorkerOperation } from "../../state/openclaw-state-worker-store.js";
import {
  captureDeliveryQueueStateContext,
  type DeliveryQueueStateContext,
} from "../delivery-queue-state-context.js";
import { releaseUnretainedDeliveryQueueMedia } from "./delivery-queue-media-spool.js";
import type {
  HeldDeliveryCloseResult,
  HeldDeliveryDeleteResult,
  HeldDeliveryResendRecord,
  HeldDeliveryWriteInput,
} from "./held-delivery-actions.kernel.js";

type WriteOptions = { assertCurrent?: () => void; signal?: AbortSignal };

export type {
  HeldDeliveryCloseResult,
  HeldDeliveryDeleteResult,
  HeldDeliveryResendRecord,
  HeldDeliveryWriteInput,
} from "./held-delivery-actions.kernel.js";

export async function closeHeldDelivery(
  input: HeldDeliveryWriteInput & { note: string },
  context: DeliveryQueueStateContext = captureDeliveryQueueStateContext(),
  options?: WriteOptions,
): Promise<HeldDeliveryCloseResult> {
  const result = await runOpenClawStateWorkerOperation(
    context.workerContext,
    (scope) => scope.execute({ type: "heldDelivery.close", input }),
    options,
  );
  if (result.status === "closed") {
    await releaseUnretainedDeliveryQueueMedia(result.mediaSources, context);
  }
  return result;
}

export async function deleteHeldDelivery(
  input: HeldDeliveryWriteInput,
  context: DeliveryQueueStateContext = captureDeliveryQueueStateContext(),
  options?: WriteOptions,
): Promise<HeldDeliveryDeleteResult> {
  const result = await runOpenClawStateWorkerOperation(
    context.workerContext,
    (scope) => scope.execute({ type: "heldDelivery.delete", input }),
    options,
  );
  if (result.status === "deleted") {
    await releaseUnretainedDeliveryQueueMedia(result.mediaSources, context);
  }
  return result;
}

export async function recordHeldDeliveryResend(
  input: HeldDeliveryWriteInput,
  context: DeliveryQueueStateContext = captureDeliveryQueueStateContext(),
  options?: WriteOptions,
): Promise<HeldDeliveryResendRecord> {
  return await runOpenClawStateWorkerOperation(
    context.workerContext,
    (scope) => scope.execute({ type: "heldDelivery.resend", input }),
    options,
  );
}

export type HeldDeliveryResendOutcome = {
  record: HeldDeliveryResendRecord;
  delivery?: { attempted: boolean; status?: string };
};
