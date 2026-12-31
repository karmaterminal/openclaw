import type { EngineConnection } from "../infra/sql-connection.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { findCarriedContinuationEntry } from "./continuation-carry.js";

export type InterruptedObligationDimension =
  | "model_dispatch"
  | "tool"
  | "child"
  | "egress"
  | "transcript"
  | "terminal_notice";

export type SessionTransitionKind = "compaction" | "runtime_swap" | "handover" | "reset" | "delete";

export type AcquireLeaseResult = {
  acquired: boolean;
  fencingGeneration: number;
};

export function acquireAgentDeliveryLease(
  db: EngineConnection,
  params: {
    entryId: string;
    turnRunId: string;
    leaseTtlMs: number;
    now: number;
  },
): AcquireLeaseResult {
  return runSqliteImmediateTransactionSync(db, () => {
    const expiresAt = params.now + params.leaseTtlMs;
    const existing = db
      .prepare(
        `SELECT turn_run_id, fencing_generation, lease_expires_at
         FROM agent_delivery_leases
         WHERE entry_id = ?`,
      )
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .get(params.entryId) as
      | { turn_run_id: string; fencing_generation: number; lease_expires_at: number }
      | undefined;

    if (!existing) {
      db.prepare(
        `INSERT INTO agent_delivery_leases(
          entry_id, turn_run_id, fencing_generation, lease_expires_at, acquired_at
        ) VALUES (?, ?, 1, ?, ?)`,
      ).run(params.entryId, params.turnRunId, expiresAt, params.now);
      return { acquired: true, fencingGeneration: 1 };
    }

    const updated = db
      .prepare(
        `UPDATE agent_delivery_leases
         SET turn_run_id = ?, fencing_generation = fencing_generation + 1, lease_expires_at = ?
         WHERE entry_id = ? AND lease_expires_at <= ?`,
      )
      .run(params.turnRunId, expiresAt, params.entryId, params.now);

    if (updated.changes === 1) {
      const next = db
        .prepare(`SELECT fencing_generation FROM agent_delivery_leases WHERE entry_id = ?`)
        // SAFETY: SQLite prepared statement projection matches the declared column list.
        .get(params.entryId) as { fencing_generation: number };
      return { acquired: true, fencingGeneration: next.fencing_generation };
    }

    return { acquired: false, fencingGeneration: existing.fencing_generation };
  });
}

export type CommitDeliveryAdoptionParams = {
  entryId: string;
  rootEntryId: string;
  sourceRecordId: string | null;
  originSummaryJson: string;
  turnRunId: string;
  fencingGeneration: number;
  bootEpoch: number;
  agentId: string;
  sessionKey: string;
  ownerLineageId: string;
  recoveryPrincipalId: string | null;
  authorityEpoch: number;
  adoptedSessionId: string;
  adoptedLifecycleRevision: string;
  expectedRecipientEpoch: string | null;
  payloadJson: string;
  now: number;
};

export type CommitDeliveryAdoptionResult =
  | { adopted: true }
  | {
      adopted: false;
      reason:
        | "stale_lease"
        | "pending_transition"
        | "head_mismatch"
        | "recipient_epoch_mismatch"
        | "already_adopted";
    };

export function commitDeliveryAdoptionInAgentDatabase(
  db: EngineConnection,
  params: CommitDeliveryAdoptionParams,
): CommitDeliveryAdoptionResult {
  return runSqliteImmediateTransactionSync(db, () => {
    const deletedLease = db
      .prepare(
        `DELETE FROM agent_delivery_leases
         WHERE entry_id = ? AND turn_run_id = ? AND fencing_generation = ?`,
      )
      .run(params.entryId, params.turnRunId, params.fencingGeneration);
    if (deletedLease.changes !== 1) {
      return { adopted: false, reason: "stale_lease" };
    }

    const pendingTransition = db
      .prepare(
        `SELECT 1 FROM session_transition_journal
         WHERE agent_id = ? AND session_key = ? AND status = 'pending'`,
      )
      .get(params.agentId, params.sessionKey);
    if (pendingTransition) {
      return { adopted: false, reason: "pending_transition" };
    }

    const node = db
      .prepare(
        `SELECT entry_json
         FROM session_nodes
         WHERE session_key = ? AND current_session_id = ?`,
      )
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .get(params.sessionKey, params.adoptedSessionId) as { entry_json: string } | undefined;
    if (!node) {
      return { adopted: false, reason: "head_mismatch" };
    }
    let recordedRev: string | undefined;
    try {
      // SAFETY: JSON payload is written by the canonical SQLite owner and validated before use.
      const parsed = JSON.parse(node.entry_json) as { lifecycleRevision?: unknown };
      if (typeof parsed.lifecycleRevision === "string") {
        recordedRev = parsed.lifecycleRevision;
      }
    } catch {
      recordedRev = undefined;
    }
    if (recordedRev !== undefined && !Object.is(recordedRev, params.adoptedLifecycleRevision)) {
      return { adopted: false, reason: "head_mismatch" };
    }

    if (params.expectedRecipientEpoch !== null) {
      const auth = db
        .prepare(`SELECT epoch FROM session_recipient_authority WHERE session_key = ?`)
        // SAFETY: SQLite prepared statement projection matches the declared column list.
        .get(params.sessionKey) as { epoch: string } | undefined;
      if (!auth || auth.epoch !== params.expectedRecipientEpoch) {
        return { adopted: false, reason: "recipient_epoch_mismatch" };
      }
    }

    const existingAdoption = db
      .prepare(`SELECT 1 FROM agent_delivery_adoptions WHERE entry_id = ?`)
      .get(params.entryId);
    if (existingAdoption) {
      return { adopted: false, reason: "already_adopted" };
    }

    db.prepare(
      `INSERT INTO agent_staged_delivery_inputs(
        entry_id, turn_run_id, agent_id, session_key, owner_lineage_id, payload_json, staged_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      params.entryId,
      params.turnRunId,
      params.agentId,
      params.sessionKey,
      params.ownerLineageId,
      params.payloadJson,
      params.now,
    );

    db.prepare(
      `INSERT INTO agent_delivery_adoptions(
        entry_id, root_entry_id, source_record_id, origin_summary_json,
        adopted_turn_run_id, execution_turn_run_id, execution_turn_generation,
        execution_boot_epoch, adoption_fencing_generation, dispatch_attempt_seq,
        agent_id, session_key, owner_lineage_id, recovery_principal_id,
        authority_epoch, adopted_session_id, adopted_lifecycle_revision,
        adopted_recipient_epoch, dispatch_target_session_id,
        dispatch_target_lifecycle_revision, dispatch_target_recipient_epoch,
        transcript_event_seq, dispatch_state, adopted_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'not_sent', ?, ?)`,
    ).run(
      params.entryId,
      params.rootEntryId,
      params.sourceRecordId,
      params.originSummaryJson,
      params.turnRunId,
      params.turnRunId,
      params.bootEpoch,
      params.fencingGeneration,
      params.agentId,
      params.sessionKey,
      params.ownerLineageId,
      params.recoveryPrincipalId,
      params.authorityEpoch,
      params.adoptedSessionId,
      params.adoptedLifecycleRevision,
      params.expectedRecipientEpoch,
      params.adoptedSessionId,
      params.adoptedLifecycleRevision,
      params.expectedRecipientEpoch,
      params.now,
      params.now,
    );

    return { adopted: true };
  });
}

export type DeliveryAdoptionReceipt = {
  entry_id: string;
  agent_id: string;
  session_key: string;
  owner_lineage_id: string;
  authority_epoch: number;
  adopted_session_id: string;
  adopted_lifecycle_revision: string;
  adopted_turn_run_id: string;
  adopted_at: number;
};

export function projectDeliveryAdoptionToStateDatabase(
  agentDb: EngineConnection,
  stateDb: EngineConnection,
  entryId: string,
  now: number,
): boolean {
  const row = readDeliveryAdoption(agentDb, entryId);
  if (!row) {
    return false;
  }
  writeDeliveryAdoptionReceipt(stateDb, row, now);
  return true;
}

export function readDeliveryAdoption(
  agentDb: EngineConnection,
  entryId: string,
): DeliveryAdoptionReceipt | undefined {
  return (
    agentDb
      .prepare(
        `SELECT entry_id, agent_id, session_key, owner_lineage_id, authority_epoch,
              adopted_session_id, adopted_lifecycle_revision, adopted_turn_run_id, adopted_at
       FROM agent_delivery_adoptions
       WHERE entry_id = ?`,
      )
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .get(entryId) as DeliveryAdoptionReceipt | undefined
  );
}

/** The first receipt wins; writing it again changes nothing. */
export function writeDeliveryAdoptionReceipt(
  stateDb: EngineConnection,
  row: DeliveryAdoptionReceipt,
  now: number,
): void {
  runSqliteImmediateTransactionSync(stateDb, () => {
    stateDb
      .prepare(
        `INSERT INTO delivery_adoption_receipts(
          entry_id, agent_id, session_key, owner_lineage_id, authority_epoch,
          adopted_session_id, adopted_lifecycle_revision, adopted_by_run_id, adopted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(entry_id) DO NOTHING`,
      )
      .run(
        row.entry_id,
        row.agent_id,
        row.session_key,
        row.owner_lineage_id,
        row.authority_epoch,
        row.adopted_session_id,
        row.adopted_lifecycle_revision,
        row.adopted_turn_run_id,
        row.adopted_at || now,
      );
  });
}

export type SessionOwnerHead = { owner_lineage_id: string; authority_epoch: number };

export function readSessionOwnerHead(
  stateDb: EngineConnection,
  params: { agentId: string; sessionKey: string },
): SessionOwnerHead | undefined {
  return (
    stateDb
      .prepare(
        `SELECT owner_lineage_id, authority_epoch
         FROM session_owner_heads
         WHERE agent_id = ? AND session_key = ?`,
      )
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .get(params.agentId, params.sessionKey) as SessionOwnerHead | undefined
  );
}

export type WakeDeliveryAdoption = {
  agentId: string;
  sessionKey: string;
  sessionId: string;
  lifecycleRevision: string;
  turnRunId: string;
  bootEpoch: number;
  ownerHead: SessionOwnerHead | undefined;
  deliveries: ReadonlyArray<{
    entryId: string;
    text: string;
    recoveryPrincipalId: string | null;
    recipientEpoch: string | null;
  }>;
  now: number;
};

/**
 * Adopts each wake under its RECEIVING turn and reports the ones that turn now owns. A refused
 * lease or head excludes the wake, so its row is never acknowledged. A row that carries a return
 * back belongs to the adoption it already has: the turn takes that one over.
 */
export function adoptWakeDeliveriesInAgentDatabase(
  db: EngineConnection,
  params: WakeDeliveryAdoption,
  onAdopted: (entryId: string, deliveryId: string) => void,
): void {
  const { agentId, sessionKey, sessionId, turnRunId, ownerHead, now } = params;
  const nodeRow = db
    .prepare(`SELECT owner_lineage_id FROM session_nodes WHERE session_key = ?`)
    // SAFETY: SQLite prepared statement projection matches the declared column list.
    .get(sessionKey) as { owner_lineage_id?: string | null } | undefined;
  for (const delivery of params.deliveries) {
    const { text, recoveryPrincipalId, recipientEpoch } = delivery;
    const entryId =
      findCarriedContinuationEntry(db, sessionKey, delivery.entryId) ?? delivery.entryId;
    const lease = acquireAgentDeliveryLease(db, { entryId, turnRunId, leaseTtlMs: 30_000, now });
    if (!lease.acquired) {
      continue;
    }
    const committed = commitDeliveryAdoptionInAgentDatabase(db, {
      entryId,
      rootEntryId: entryId,
      sourceRecordId: null,
      originSummaryJson: JSON.stringify({ sessionKey }),
      turnRunId,
      fencingGeneration: lease.fencingGeneration,
      bootEpoch: params.bootEpoch,
      agentId,
      sessionKey,
      ownerLineageId: ownerHead?.owner_lineage_id ?? nodeRow?.owner_lineage_id ?? sessionId,
      recoveryPrincipalId,
      authorityEpoch: ownerHead?.authority_epoch ?? 1,
      adoptedSessionId: sessionId,
      adoptedLifecycleRevision: params.lifecycleRevision,
      expectedRecipientEpoch: recipientEpoch,
      payloadJson: JSON.stringify({ text }),
      now,
    });
    if (!committed.adopted && committed.reason !== "already_adopted") {
      continue;
    }
    if (!committed.adopted) {
      // Carried not_sent row: bind receiving run as the execution turn of that SAME adoption row
      // (no second adoption row, no new obligation).
      const bound = db
        .prepare(
          `UPDATE agent_delivery_adoptions
           SET execution_turn_run_id = ?, execution_boot_epoch = ?,
               dispatch_target_session_id = ?, dispatch_target_lifecycle_revision = ?,
               source_record_id = ?, updated_at = ?
           WHERE entry_id = ? AND dispatch_state = 'not_sent'`,
        )
        .run(
          turnRunId,
          params.bootEpoch,
          sessionId,
          params.lifecycleRevision,
          // The queue row that brought the return back, so that row is never handed out again.
          entryId === delivery.entryId ? null : delivery.entryId,
          now,
          entryId,
        );
      if (bound.changes !== 1) {
        // Another turn's model was started on it, so this turn does not take it.
        continue;
      }
      db.prepare(`UPDATE agent_staged_delivery_inputs SET turn_run_id = ? WHERE entry_id = ?`).run(
        turnRunId,
        entryId,
      );
    }
    onAdopted(entryId, delivery.entryId);
  }
}

export function recordInterruptedObligationWithDimensions(
  db: EngineConnection,
  params: {
    entryId: string;
    sourceRecordId: string | null;
    originSummaryJson: string;
    turnRunId: string;
    agentId: string;
    sessionKey: string;
    ownerLineageId: string;
    recoveryPrincipalId: string | null;
    authorityEpoch: number;
    lastProvenStage:
      | "adopted_staged"
      | "promoted_to_transcript"
      | "dispatch_initiated"
      | "tool_call_persisted_result_missing"
      | "run_terminal_recorded"
      | "egress_pending";
    knownEffectsJson: string;
    dimensions: readonly InterruptedObligationDimension[];
    now: number;
  },
): void {
  runSqliteImmediateTransactionSync(db, () => {
    if (params.dimensions.length === 0) {
      throw new Error("Interrupted obligation requires at least one dimension");
    }
    // Owner-decision precedence: NEVER overwrite a committed owner disposition on boot/recovery!
    const existing = db
      .prepare(`SELECT disposition FROM agent_interrupted_obligations WHERE entry_id = ?`)
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .get(params.entryId) as { disposition: string } | undefined;
    if (existing && existing.disposition !== "open_interrupted") {
      return;
    }
    db.prepare(
      `UPDATE agent_delivery_adoptions
       SET dispatch_state = 'interrupted_open', updated_at = ?
       WHERE entry_id = ?`,
    ).run(params.now, params.entryId);

    db.prepare(
      `INSERT INTO agent_interrupted_obligations(
        entry_id, source_record_id, origin_summary_json, turn_run_id,
        agent_id, session_key, owner_lineage_id, recovery_principal_id,
        authority_epoch, last_proven_stage, known_effects_json, disposition,
        replacement_entry_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open_interrupted', NULL, ?, ?)
      ON CONFLICT(entry_id) DO UPDATE SET
        source_record_id = excluded.source_record_id,
        origin_summary_json = excluded.origin_summary_json,
        turn_run_id = excluded.turn_run_id,
        agent_id = excluded.agent_id,
        session_key = excluded.session_key,
        owner_lineage_id = excluded.owner_lineage_id,
        recovery_principal_id = excluded.recovery_principal_id,
        authority_epoch = excluded.authority_epoch,
        last_proven_stage = excluded.last_proven_stage,
        known_effects_json = excluded.known_effects_json,
        disposition = 'open_interrupted',
        replacement_entry_id = NULL,
        updated_at = excluded.updated_at`,
    ).run(
      params.entryId,
      params.sourceRecordId,
      params.originSummaryJson,
      params.turnRunId,
      params.agentId,
      params.sessionKey,
      params.ownerLineageId,
      params.recoveryPrincipalId,
      params.authorityEpoch,
      params.lastProvenStage,
      params.knownEffectsJson,
      params.now,
      params.now,
    );

    const insertDim = db.prepare(
      `INSERT INTO agent_interrupted_obligation_dimensions(entry_id, dimension)
       VALUES (?, ?)
       ON CONFLICT(entry_id, dimension) DO NOTHING`,
    );
    for (const dim of params.dimensions) {
      insertDim.run(params.entryId, dim);
    }
  });
}

const openTransitionIntents = new Set<string>();

export function trackOpenSessionTransition(intentId: string): () => void {
  openTransitionIntents.add(intentId);
  return () => void openTransitionIntents.delete(intentId);
}

export function listOpenSessionTransitions(): string[] {
  return [...openTransitionIntents];
}

/** Only the Gateway thread knows which transitions are open, so a worker is told. */
export function abortAbandonedSessionTransitions(
  db: EngineConnection,
  openIntents: readonly string[] = listOpenSessionTransitions(),
): void {
  runSqliteImmediateTransactionSync(db, () => {
    const pending = db
      .prepare(`SELECT intent_id FROM session_transition_journal WHERE status = 'pending'`)
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .all() as Array<{ intent_id: string }>;
    for (const { intent_id: intentId } of pending) {
      if (!openIntents.includes(intentId)) {
        abortSessionTransitionJournal(db, intentId);
      }
    }
  });
}

export function beginSessionTransitionJournal(
  db: EngineConnection,
  params: {
    intentId: string;
    agentId: string;
    sessionKey: string;
    kind: SessionTransitionKind;
    predecessorSessionId: string;
    predecessorLifecycleRevision: string;
    predecessorRecipientEpoch: string | null;
    now: number;
  },
): void {
  runSqliteImmediateTransactionSync(db, () => {
    db.prepare(
      `INSERT INTO session_transition_journal(
        intent_id, agent_id, session_key, kind,
        predecessor_session_id, predecessor_lifecycle_revision,
        predecessor_recipient_epoch, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    ).run(
      params.intentId,
      params.agentId,
      params.sessionKey,
      params.kind,
      params.predecessorSessionId,
      params.predecessorLifecycleRevision,
      params.predecessorRecipientEpoch,
      params.now,
    );
  });
}

export function commitSessionTransitionJournal(
  db: EngineConnection,
  params: {
    intentId: string;
    committedSessionId: string;
    committedLifecycleRevision: string;
    committedRecipientEpoch: string | null;
  },
): boolean {
  return runSqliteImmediateTransactionSync(db, () => {
    const res = db
      .prepare(
        `UPDATE session_transition_journal
         SET status = 'committed',
             committed_session_id = ?,
             committed_lifecycle_revision = ?,
             committed_recipient_epoch = ?
         WHERE intent_id = ? AND status = 'pending'`,
      )
      .run(
        params.committedSessionId,
        params.committedLifecycleRevision,
        params.committedRecipientEpoch,
        params.intentId,
      );
    return res.changes === 1;
  });
}

export function abortSessionTransitionJournal(db: EngineConnection, intentId: string): boolean {
  return runSqliteImmediateTransactionSync(db, () => {
    const res = db
      .prepare(
        `UPDATE session_transition_journal
         SET status = 'aborted'
         WHERE intent_id = ? AND status = 'pending'`,
      )
      .run(intentId);
    return res.changes === 1;
  });
}
