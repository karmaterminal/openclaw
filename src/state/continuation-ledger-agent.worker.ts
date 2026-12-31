// The continuation effect ledger as agent worker commands. The kernels are the ones the SQLite
// Gateway runs on its own thread; PostgreSQL refuses that thread, so it runs them here.
import { hasAdoptedContinuationDelivery } from "./continuation-carry.js";
import {
  recordContinuationEffectOutcome,
  recordContinuationEffectTimeoutBarrier,
  type ContinuationEffectOutcome,
} from "./continuation-effect-ledger.js";
import {
  abortSessionTransitionJournal,
  adoptWakeDeliveriesInAgentDatabase,
  beginSessionTransitionJournal,
  commitSessionTransitionJournal,
  readDeliveryAdoption,
  type DeliveryAdoptionReceipt,
  type WakeDeliveryAdoption,
} from "./continuation-lineage-adoption.js";
import {
  claimContinuationTurnEffect,
  disposeContinuationOperation,
  listPendingBlockedActions,
  reelectInterruptedObligation,
  type ContinuationTurnEffectClaim,
} from "./continuation-owner-decisions.js";
import {
  hasContinuationRouteBlock,
  type ContinuationRouteBlockKey,
} from "./continuation-route-block.js";
import {
  handBackUndispatchedContinuationTurn,
  promoteAdoptedTurnStagedInputsToUncertain,
  readReelectedReplacementDelivery,
  readReelectedReplacementDeliveries,
  readTransferredNotSentDeliveries,
  runAgentContinuationCustodyBoot,
  settleAdoptedContinuationTurnOnFinish,
} from "./continuation-settlement-boot.js";
import { readAdoptedContinuationTurn } from "./continuation-turn-read.js";
import type { OpenClawAgentDatabase } from "./openclaw-agent-db-contract.js";
import type { AgentWorkerOperationContext } from "./openclaw-agent-operation-context.js";
import type { WorkerOperationHandlers, WorkerOperations } from "./worker-operation-registry.js";

const OWNER = "Continuation ledger";

/** One write transaction, committed once the Gateway still admits it. */
function write<T>(
  { writeTransaction, admit }: AgentWorkerOperationContext,
  label: string,
  operation: (db: OpenClawAgentDatabase["db"]) => T,
): T {
  return writeTransaction(label, OWNER, ({ db }) => {
    const result = operation(db);
    admit("commit");
    return result;
  });
}

export const continuationLedgerAgentOperations = {
  "continuation.turn.read": (turnRunId: string, { open }) =>
    readAdoptedContinuationTurn(open().db, turnRunId),
  "continuation.turn.promote": (
    input: Parameters<typeof promoteAdoptedTurnStagedInputsToUncertain>[1],
    context,
  ) =>
    write(context, "continuation.turn.promote", (db) =>
      promoteAdoptedTurnStagedInputsToUncertain(db, input),
    ),
  "continuation.turn.settle": (
    input: Parameters<typeof settleAdoptedContinuationTurnOnFinish>[1],
    context,
  ) =>
    write(context, "continuation.turn.settle", (db) =>
      settleAdoptedContinuationTurnOnFinish(db, input),
    ),
  "continuation.turn.handBack": (
    input: Parameters<typeof handBackUndispatchedContinuationTurn>[1],
    context,
  ) =>
    write(context, "continuation.turn.handBack", (db) =>
      handBackUndispatchedContinuationTurn(db, input),
    ),
  "continuation.route.read": (input: ContinuationRouteBlockKey, { open }) =>
    hasContinuationRouteBlock(open().db, input),
  "continuation.delivery.adopted": (
    input: Parameters<typeof hasAdoptedContinuationDelivery>[1],
    { open },
  ) => hasAdoptedContinuationDelivery(open().db, input),
  "continuation.effect.claim": (input: ContinuationTurnEffectClaim, context) =>
    write(context, "continuation.effect.claim", (db) => claimContinuationTurnEffect(db, input)),
  "continuation.effect.finish": (
    input: {
      opId: string;
      /** `registered_unknown` leaves the outcome open and bars the turn's later effects. */
      outcome: ContinuationEffectOutcome;
      now: number;
    },
    context,
  ) =>
    write(context, "continuation.effect.finish", (db) => {
      const { opId, outcome, now } = input;
      if (outcome === "registered_unknown") {
        return recordContinuationEffectTimeoutBarrier(db, { opId, now }).barrierSet;
      }
      return recordContinuationEffectOutcome(db, { opId, outcome, now });
    }),
  "continuation.wake.adopt": (
    input: WakeDeliveryAdoption,
    context,
  ): Array<{ deliveryId: string; receipt: DeliveryAdoptionReceipt }> =>
    write(context, "continuation.wake.adopt", (db) => {
      const adopted: Array<{ deliveryId: string; receipt: DeliveryAdoptionReceipt }> = [];
      adoptWakeDeliveriesInAgentDatabase(db, input, (entryId, deliveryId) => {
        const receipt = readDeliveryAdoption(db, entryId);
        if (receipt) {
          adopted.push({ deliveryId, receipt });
        }
      });
      return adopted;
    }),
  "continuation.boot.fence": (
    input: { currentBootEpoch: number; openTransitionIntents: string[]; now: number },
    context,
  ) =>
    write(context, "continuation.boot.fence", (db) => {
      const { transferredEntries } = runAgentContinuationCustodyBoot(db, input);
      return [
        ...readTransferredNotSentDeliveries(db, transferredEntries),
        ...readReelectedReplacementDeliveries(db),
      ];
    }),
  "continuation.obligation.reelect": (
    input: Parameters<typeof reelectInterruptedObligation>[1],
    context,
  ) =>
    write(context, "continuation.obligation.reelect", (db) => ({
      ...reelectInterruptedObligation(db, input),
      delivery: readReelectedReplacementDelivery(db, input.entryId),
    })),
  "continuation.operation.dispose": (
    input: Parameters<typeof disposeContinuationOperation>[1],
    context,
  ) =>
    write(context, "continuation.operation.dispose", (db) =>
      disposeContinuationOperation(db, input),
    ),
  "continuation.pendingActions.list": (
    input: Parameters<typeof listPendingBlockedActions>[1],
    { open },
  ) => listPendingBlockedActions(open().db, input),
  "continuation.transition.begin": (
    input: Parameters<typeof beginSessionTransitionJournal>[1],
    context,
  ) =>
    write(context, "continuation.transition.begin", (db) =>
      beginSessionTransitionJournal(db, input),
    ),
  "continuation.transition.finish": (
    input:
      | { committed: true; journal: Parameters<typeof commitSessionTransitionJournal>[1] }
      | { committed: false; intentId: string },
    context,
  ) =>
    write(context, "continuation.transition.finish", (db) =>
      input.committed
        ? commitSessionTransitionJournal(db, input.journal)
        : abortSessionTransitionJournal(db, input.intentId),
    ),
} satisfies WorkerOperationHandlers<AgentWorkerOperationContext>;

export type ContinuationLedgerAgentOperations = WorkerOperations<
  typeof continuationLedgerAgentOperations
>;
