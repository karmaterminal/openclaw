// The shared-state half of the continuation ledger as state worker commands.
import {
  readSessionOwnerHead,
  writeDeliveryAdoptionReceipt,
  type DeliveryAdoptionReceipt,
} from "./continuation-lineage-adoption.js";
import { nextGatewayContinuationBootEpoch } from "./continuation-settlement-boot.js";
import type { WorkerOperations, WorkerWriteOperationContext } from "./worker-operation-registry.js";

export const continuationLedgerStateOperations = {
  "continuation.bootEpoch.next": ({ now }: { now: number }, context: WorkerWriteOperationContext) =>
    context.write(({ db }) => nextGatewayContinuationBootEpoch(db, now), {
      operationLabel: "continuation.bootEpoch.next",
    }),
  "continuation.ownerHead.read": (
    input: { agentId: string; sessionKey: string },
    context: WorkerWriteOperationContext,
  ) => readSessionOwnerHead(context.open().db, input),
  "continuation.adoption.project": (
    { receipts, now }: { receipts: DeliveryAdoptionReceipt[]; now: number },
    context: WorkerWriteOperationContext,
  ) =>
    context.write(
      ({ db }) => {
        for (const receipt of receipts) {
          writeDeliveryAdoptionReceipt(db, receipt, now);
        }
      },
      { operationLabel: "continuation.adoption.project" },
    ),
};

export type ContinuationLedgerStateOperations = WorkerOperations<
  typeof continuationLedgerStateOperations
>;
