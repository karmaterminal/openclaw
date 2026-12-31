// The queue identity of a return that goes back to its session before the model saw it. The queue
// remembers every key it completed, so a return that goes back twice needs two keys.
import { resolveSessionDeliveryId } from "../infra/session-delivery-queue-storage.js";
import type { EngineConnection } from "../infra/sql-connection.js";

/** Marks a turn nobody runs: it holds the return until the wake that carries it is adopted. */
const HANDED_BACK_TURN = /(?::boot-\d+|:retry)+$/;

export type HandedBackDelivery = {
  entry_id: string;
  session_key: string;
  adopted_turn_run_id: string;
  execution_turn_run_id: string;
};

/** Stable until a turn adopts the return again, so repeating a hand-back queues nothing twice. */
export function continuationCarryKey(delivery: HandedBackDelivery): string {
  const lastTurn = delivery.execution_turn_run_id.replace(HANDED_BACK_TURN, "");
  return lastTurn === delivery.adopted_turn_run_id
    ? `carry:${delivery.entry_id}`
    : `carry:${delivery.entry_id}:${lastTurn}`;
}

/**
 * Who has the return of a queue row: it comes back under a row of its own, a turn took it and has
 * not shown it to the model yet, or the model was started on it, however that turn ended.
 */
export type ContinuationDeliveryHolder = "carry" | "undispatched" | "dispatched";

export function readContinuationDeliveryHolder(
  db: EngineConnection,
  { sessionKey, deliveryId }: { sessionKey: string; deliveryId: string },
): ContinuationDeliveryHolder | null {
  const adopted = db
    .prepare(
      `SELECT dispatch_state, execution_turn_run_id FROM agent_delivery_adoptions
       WHERE session_key = ? AND (entry_id = ? OR source_record_id = ?) LIMIT 1`,
    )
    // SAFETY: The prepared statement projection matches the declared column list.
    .get(sessionKey, deliveryId, deliveryId) as
    | { dispatch_state: string; execution_turn_run_id: string }
    | undefined;
  if (!adopted) {
    return null;
  }
  if (adopted.dispatch_state !== "not_sent") {
    return "dispatched";
  }
  return HANDED_BACK_TURN.test(adopted.execution_turn_run_id) ? "carry" : "undispatched";
}

/** The adopted return a queue row carries back, or undefined for a row of its own. */
export function findCarriedContinuationEntry(
  db: EngineConnection,
  sessionKey: string,
  deliveryId: string,
): string | undefined {
  const taken = db
    .prepare(
      `SELECT entry_id FROM agent_delivery_adoptions
       WHERE session_key = ? AND source_record_id = ?`,
    )
    // SAFETY: The prepared statement projection matches the declared column list.
    .get(sessionKey, deliveryId) as { entry_id: string } | undefined;
  if (taken) {
    return taken.entry_id;
  }
  const waiting = db
    .prepare(
      `SELECT entry_id, session_key, adopted_turn_run_id, execution_turn_run_id
       FROM agent_delivery_adoptions
       WHERE session_key = ? AND dispatch_state = 'not_sent'`,
    )
    // SAFETY: The prepared statement projection matches the declared column list.
    .all(sessionKey) as HandedBackDelivery[];
  return waiting.find(
    (row) =>
      HANDED_BACK_TURN.test(row.execution_turn_run_id) &&
      resolveSessionDeliveryId(continuationCarryKey(row)) === deliveryId,
  )?.entry_id;
}
