import type { EngineConnection } from "../infra/sql-connection.js";

export type AdoptedContinuationTurn = {
  entryIds: string[];
  rootEntryIds: string[];
  fenced: boolean;
};

/** The deliveries a turn adopted, or undefined for a turn that adopted none. */
export function readAdoptedContinuationTurn(
  db: EngineConnection,
  turnRunId: string,
): AdoptedContinuationTurn | undefined {
  const rows = db
    .prepare(
      `SELECT entry_id, root_entry_id
       FROM agent_delivery_adoptions
       WHERE execution_turn_run_id = ?`,
    )
    // SAFETY: The prepared statement projection matches the declared column list.
    .all(turnRunId) as Array<{ entry_id: string; root_entry_id: string }>;
  if (rows.length === 0) {
    return undefined;
  }
  return {
    entryIds: rows.map((row) => row.entry_id),
    rootEntryIds: rows.map((row) => row.root_entry_id),
    fenced:
      db.prepare(`SELECT 1 FROM agent_fenced_turns WHERE turn_run_id = ?`).get(turnRunId) !==
      undefined,
  };
}
