import type { EngineConnection } from "../infra/sql-connection.js";
import type {
  ContinuationCustodyProofRead,
  ContinuationCustodyStoreRead,
} from "./continuation-custody-read.worker-contract.js";
import {
  AGENT_CONTINUATION_POSTGRES_RETIRED_RELATIONS,
  STATE_CONTINUATION_POSTGRES_RETIRED_RELATIONS,
} from "./continuation-postgres-retired-relations.js";

export type ContinuationCustodyStoreProofRead = ContinuationCustodyStoreRead &
  ContinuationCustodyProofRead;

const AGENT_OPEN_WORK = {
  agent_delivery_adoptions: "dispatch_state IN ('not_sent', 'uncertain')",
  agent_turn_effect_inventory: "sealed = 0",
  agent_interrupted_obligations: "disposition = 'open_interrupted'",
} as const;

const STATE_OPEN_WORK = {
  continuation_records: "status IN ('queued', 'running') OR terminal_notice_pending IS NOT NULL",
} as const;

function count(db: EngineConnection, relation: string, where?: string): number {
  const row = db
    .prepare(
      `SELECT CAST(COUNT(*) AS INTEGER) AS count FROM ${relation}${where ? ` WHERE ${where}` : ""}`,
    )
    .get() as { count?: unknown } | undefined;
  return Number(row?.count ?? 0);
}

/**
 * Reads every classified continuation relation of one store (design §16.2): open work (b) and a
 * complete read of every other relation (c). An absent relation reads as empty only when
 * `missingAllowed` says no row can exist without it (a first-use table, or one the store's schema
 * removed); otherwise the store is unreadable.
 */
function readProof(
  db: EngineConnection,
  relations: readonly string[],
  openWork: Readonly<Record<string, string>>,
  existing: ReadonlySet<string>,
  missingAllowed: boolean,
): ContinuationCustodyProofRead {
  const proof: ContinuationCustodyProofRead = { openWork: [], rows: [] };
  for (const relation of relations) {
    if (!existing.has(relation)) {
      if (!missingAllowed) {
        throw new Error(`Continuation custody proof cannot read ${relation}`);
      }
      continue;
    }
    proof.rows.push({ relation, count: count(db, relation) });
    const open = openWork[relation];
    if (open) {
      const pending = count(db, relation, open);
      if (pending > 0) {
        proof.openWork.push({ relation, count: pending });
      }
    }
  }
  return proof;
}

export function readAgentContinuationCustodyProof(
  db: EngineConnection,
  existing: ReadonlySet<string>,
  missingAllowed: boolean,
): ContinuationCustodyStoreProofRead {
  const proof = readProof(
    db,
    AGENT_CONTINUATION_POSTGRES_RETIRED_RELATIONS,
    AGENT_OPEN_WORK,
    existing,
    missingAllowed,
  );
  return { ...readAgentContinuationCustodyKeys(db, existing), ...proof };
}

export function readStateContinuationCustodyProof(
  db: EngineConnection,
  existing: ReadonlySet<string>,
  missingAllowed: boolean,
): ContinuationCustodyProofRead {
  return readProof(
    db,
    STATE_CONTINUATION_POSTGRES_RETIRED_RELATIONS,
    STATE_OPEN_WORK,
    existing,
    missingAllowed,
  );
}

export function readAgentContinuationCustodyKeys(
  db: EngineConnection,
  existing: ReadonlySet<string>,
): ContinuationCustodyStoreRead {
  const read: ContinuationCustodyStoreRead = {
    openAdoptionSessions: [],
    adoptedTurnRunIds: [],
    liveInventoryTurnRunIds: [],
  };
  if (existing.has("agent_delivery_adoptions")) {
    for (const row of db
      .prepare(
        `SELECT agent_id, session_key FROM agent_delivery_adoptions
         WHERE dispatch_state IN ('not_sent', 'uncertain')`,
      )
      .all()) {
      read.openAdoptionSessions.push([String(row.agent_id), String(row.session_key)]);
    }
    for (const row of db
      .prepare(`SELECT DISTINCT execution_turn_run_id FROM agent_delivery_adoptions`)
      .all()) {
      read.adoptedTurnRunIds.push(String(row.execution_turn_run_id));
    }
  }
  if (existing.has("agent_turn_effect_inventory")) {
    for (const row of db
      .prepare(`SELECT turn_run_id FROM agent_turn_effect_inventory WHERE sealed = 0`)
      .all()) {
      read.liveInventoryTurnRunIds.push(String(row.turn_run_id));
    }
  }
  return read;
}
