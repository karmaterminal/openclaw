// Continuation (karmaterminal): continuation requires SQLite for now, so these relations leave the
// PostgreSQL schemas (agent v51, state v44) and stay in the SQLite ones. Each list is in code-point
// order: the retirement step locks, checks and drops in this order, and the PostgreSQL generator
// keeps exactly these tables SQLite-only.
export const AGENT_CONTINUATION_POSTGRES_RETIRED_RELATIONS = [
  "agent_delivery_adoptions",
  "agent_delivery_leases",
  "agent_effect_operation_entries",
  "agent_effect_operations",
  "agent_effect_risk_decisions",
  "agent_fenced_turns",
  "agent_interrupted_obligation_dimensions",
  "agent_interrupted_obligations",
  "agent_pending_blocked_actions",
  "agent_staged_delivery_inputs",
  "agent_turn_effect_inventory",
  "session_transition_journal",
] as const;

export const STATE_CONTINUATION_POSTGRES_RETIRED_RELATIONS = [
  "continuation_fold_cohort_members",
  "continuation_fold_cohort_targets",
  "continuation_fold_cohorts",
  "continuation_payload_transfers",
  "continuation_records",
  "delivery_adoption_receipts",
  "session_owner_heads",
  "session_owner_lineage_edges",
  "session_owner_lineage_members",
  "session_owner_transition_intents",
] as const;

// The retired PostgreSQL DDL is history: v50 and v43 stores were created with exactly these bytes,
// and the ladder, the predecessor port descriptors and backup restore rebuild those layouts from it.
export const AGENT_CONTINUATION_RETIRED_POSTGRES_SQL_SHA256 =
  "1d27f7d1b904029be89d4075550585863f6d96a695ad1d87621ed92c37a3ab83";
export const STATE_CONTINUATION_RETIRED_POSTGRES_SQL_SHA256 =
  "c8a12f13b1f69b4c99a646f50b7eee8fd9ef25489b40e6c58a5dde726c29e8e4";
