import type { OpenClawStateDatabase } from "../../state/openclaw-state-db-contract.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import type { WorkerOperationContext } from "../../state/worker-operation-registry.js";
import {
  closeHeldDeliveryInDatabase,
  deleteHeldDeliveryInDatabase,
  recordHeldDeliveryResendInDatabase,
} from "./held-delivery-actions.kernel.js";

function writeOperation<Input, Output>(
  operationLabel: string,
  operation: (database: OpenClawStateDatabase, input: Input) => Output,
) {
  return (input: Input, { open, stateOptions }: WorkerOperationContext): Output =>
    runOpenClawStateWriteTransaction(
      (database) => operation(database, input),
      { database: open(), ...stateOptions() },
      { operationLabel },
    );
}

export const heldDeliveryOperations = {
  "heldDelivery.close": writeOperation(
    "heldDelivery.close",
    (database, input: Parameters<typeof closeHeldDeliveryInDatabase>[1]) =>
      closeHeldDeliveryInDatabase(database, input),
  ),
  "heldDelivery.delete": writeOperation(
    "heldDelivery.delete",
    (database, input: Parameters<typeof deleteHeldDeliveryInDatabase>[1]) =>
      deleteHeldDeliveryInDatabase(database, input),
  ),
  "heldDelivery.resend": writeOperation(
    "heldDelivery.resend",
    (database, input: Parameters<typeof recordHeldDeliveryResendInDatabase>[1]) =>
      recordHeldDeliveryResendInDatabase(database, input),
  ),
};
