-- Frozen retired continuation DDL (agent v50); the owner supplies search_path and the transaction.

CREATE TABLE "agent_delivery_adoptions" (
  "entry_id" text COLLATE "C" NOT NULL,
  "root_entry_id" text COLLATE "C" NOT NULL,
  "source_record_id" text COLLATE "C",
  "origin_summary_json" text COLLATE "C" NOT NULL,
  "adopted_turn_run_id" text COLLATE "C" NOT NULL,
  "execution_turn_run_id" text COLLATE "C" NOT NULL,
  "execution_turn_generation" bigint NOT NULL DEFAULT 1,
  "execution_boot_epoch" bigint NOT NULL DEFAULT 0,
  "adoption_fencing_generation" bigint NOT NULL DEFAULT 1,
  "dispatch_attempt_seq" bigint NOT NULL DEFAULT 0,
  "agent_id" text COLLATE "C" NOT NULL,
  "session_key" text COLLATE "C" NOT NULL,
  "owner_lineage_id" text COLLATE "C" NOT NULL,
  "recovery_principal_id" text COLLATE "C",
  "authority_epoch" bigint NOT NULL,
  "adopted_session_id" text COLLATE "C" NOT NULL,
  "adopted_lifecycle_revision" text COLLATE "C" NOT NULL,
  "adopted_recipient_epoch" text COLLATE "C",
  "dispatch_target_session_id" text COLLATE "C" NOT NULL,
  "dispatch_target_lifecycle_revision" text COLLATE "C" NOT NULL,
  "dispatch_target_recipient_epoch" text COLLATE "C",
  "transcript_event_seq" bigint,
  "dispatch_state" text COLLATE "C" NOT NULL,
  "adopted_at" bigint NOT NULL,
  "updated_at" bigint NOT NULL,
  PRIMARY KEY ("entry_id"),
  CHECK (("dispatch_state" IN ('not_sent', 'uncertain', 'sent_completed', 'sent_failed', 'interrupted_open', 'held_handover_unsent', 'released_to_owner', 'resolved_by_owner', 'cancelled_by_owner', 'fenced_reset_rule_a', 'fenced_session_deleted')))
);

CREATE TABLE "agent_delivery_leases" (
  "entry_id" text COLLATE "C" NOT NULL,
  "turn_run_id" text COLLATE "C" NOT NULL,
  "fencing_generation" bigint NOT NULL DEFAULT 1,
  "lease_expires_at" bigint NOT NULL,
  "acquired_at" bigint NOT NULL,
  PRIMARY KEY ("entry_id")
);

CREATE TABLE "agent_effect_operation_entries" (
  "op_id" text COLLATE "C" NOT NULL,
  "root_entry_id" text COLLATE "C" NOT NULL,
  "entry_id" text COLLATE "C" NOT NULL,
  PRIMARY KEY ("op_id", "entry_id")
);

CREATE TABLE "agent_effect_operations" (
  "op_id" text COLLATE "C" NOT NULL,
  "invocation_key" text COLLATE "C" NOT NULL,
  "pending_action_id" text COLLATE "C",
  "turn_run_id" text COLLATE "C" NOT NULL,
  "effect_kind" text COLLATE "C" NOT NULL,
  "conflict_scope_key" text COLLATE "C" NOT NULL,
  "payload_digest_sha256" text COLLATE "C" NOT NULL,
  "egress_idempotency_key" text COLLATE "C",
  "in_flight_active" bigint NOT NULL DEFAULT 1,
  "effect_outcome" text COLLATE "C" NOT NULL,
  "created_at" bigint NOT NULL,
  "updated_at" bigint NOT NULL,
  PRIMARY KEY ("op_id"),
  CHECK (("effect_kind" IN ('tool', 'child_spawn', 'channel_egress'))),
  CHECK (("in_flight_active" IN (0, 1))),
  CHECK (("effect_outcome" IN ('not_required', 'registered_unknown', 'confirmed_succeeded', 'confirmed_failed'))),
  UNIQUE ("invocation_key"),
  UNIQUE ("pending_action_id")
);

CREATE TABLE "agent_effect_risk_decisions" (
  "decision_id" text COLLATE "C" NOT NULL,
  "op_id" text COLLATE "C" NOT NULL,
  "decision" text COLLATE "C" NOT NULL,
  "decided_by_principal_id" text COLLATE "C" NOT NULL,
  "for_pending_action_id" text COLLATE "C",
  "for_payload_digest_sha256" text COLLATE "C",
  "consumed_by_op_id" text COLLATE "C",
  "revoked_by_decision_id" text COLLATE "C",
  "created_at" bigint NOT NULL,
  PRIMARY KEY ("decision_id"),
  CHECK (("decision" IN ('accepted_risk', 'abandoned')))
);

CREATE TABLE "agent_fenced_turns" (
  "turn_run_id" text COLLATE "C" NOT NULL,
  "agent_id" text COLLATE "C" NOT NULL,
  "session_key" text COLLATE "C" NOT NULL,
  "fenced_reason" text COLLATE "C" NOT NULL,
  "fenced_at" bigint NOT NULL,
  PRIMARY KEY ("turn_run_id")
);

CREATE TABLE "agent_interrupted_obligation_dimensions" (
  "entry_id" text COLLATE "C" NOT NULL,
  "dimension" text COLLATE "C" NOT NULL,
  PRIMARY KEY ("entry_id", "dimension"),
  CHECK (("dimension" IN ('model_dispatch', 'tool', 'child', 'egress', 'transcript', 'terminal_notice')))
);

CREATE TABLE "agent_interrupted_obligations" (
  "entry_id" text COLLATE "C" NOT NULL,
  "source_record_id" text COLLATE "C",
  "origin_summary_json" text COLLATE "C" NOT NULL,
  "turn_run_id" text COLLATE "C" NOT NULL,
  "agent_id" text COLLATE "C" NOT NULL,
  "session_key" text COLLATE "C" NOT NULL,
  "owner_lineage_id" text COLLATE "C" NOT NULL,
  "recovery_principal_id" text COLLATE "C",
  "authority_epoch" bigint NOT NULL,
  "last_proven_stage" text COLLATE "C" NOT NULL,
  "known_effects_json" text COLLATE "C" NOT NULL DEFAULT '{}',
  "disposition" text COLLATE "C" NOT NULL DEFAULT 'open_interrupted',
  "replacement_entry_id" text COLLATE "C",
  "created_at" bigint NOT NULL,
  "updated_at" bigint NOT NULL,
  PRIMARY KEY ("entry_id"),
  CHECK (("last_proven_stage" IN ('adopted_staged', 'promoted_to_transcript', 'dispatch_initiated', 'tool_call_persisted_result_missing', 'run_terminal_recorded', 'egress_pending'))),
  CHECK (("disposition" IN ('open_interrupted', 're_elected_new_entry', 'resolved_by_owner', 'cancelled_by_owner')))
);

CREATE TABLE "agent_pending_blocked_actions" (
  "pending_action_id" text COLLATE "C" NOT NULL,
  "turn_run_id" text COLLATE "C" NOT NULL,
  "entry_id" text COLLATE "C" NOT NULL,
  "effect_kind" text COLLATE "C" NOT NULL,
  "conflict_scope_key" text COLLATE "C" NOT NULL,
  "payload_digest_sha256" text COLLATE "C" NOT NULL,
  "affected_entries_json" text COLLATE "C" NOT NULL,
  "private_payload_json" text COLLATE "C" NOT NULL,
  "created_at" bigint NOT NULL,
  PRIMARY KEY ("pending_action_id"),
  CHECK (("effect_kind" IN ('tool', 'child_spawn', 'channel_egress')))
);

CREATE TABLE "agent_staged_delivery_inputs" (
  "entry_id" text COLLATE "C" NOT NULL,
  "turn_run_id" text COLLATE "C" NOT NULL,
  "agent_id" text COLLATE "C" NOT NULL,
  "session_key" text COLLATE "C" NOT NULL,
  "owner_lineage_id" text COLLATE "C" NOT NULL,
  "payload_json" text COLLATE "C" NOT NULL,
  "staged_at" bigint NOT NULL,
  PRIMARY KEY ("entry_id")
);

CREATE TABLE "agent_turn_effect_inventory" (
  "turn_run_id" text COLLATE "C" NOT NULL,
  "next_invocation_seq" bigint NOT NULL DEFAULT 1,
  "has_ended_unknown" bigint NOT NULL DEFAULT 0,
  "sealed" bigint NOT NULL DEFAULT 0,
  "expected_op_count" bigint NOT NULL DEFAULT 0,
  "updated_at" bigint NOT NULL,
  PRIMARY KEY ("turn_run_id"),
  CHECK (("next_invocation_seq" >= 1)),
  CHECK (("has_ended_unknown" IN (0, 1))),
  CHECK (("sealed" IN (0, 1)))
);

CREATE TABLE "session_transition_journal" (
  "intent_id" text COLLATE "C" NOT NULL,
  "agent_id" text COLLATE "C" NOT NULL,
  "session_key" text COLLATE "C" NOT NULL,
  "kind" text COLLATE "C" NOT NULL,
  "predecessor_session_id" text COLLATE "C" NOT NULL,
  "predecessor_lifecycle_revision" text COLLATE "C" NOT NULL,
  "predecessor_recipient_epoch" text COLLATE "C",
  "status" text COLLATE "C" NOT NULL,
  "committed_session_id" text COLLATE "C",
  "committed_lifecycle_revision" text COLLATE "C",
  "committed_recipient_epoch" text COLLATE "C",
  "created_at" bigint NOT NULL,
  PRIMARY KEY ("intent_id"),
  CHECK (("kind" IN ('compaction', 'runtime_swap', 'handover', 'reset', 'delete'))),
  CHECK (("status" IN ('pending', 'committed', 'aborted')))
);

CREATE INDEX "idx_agent_delivery_adoptions_root" ON "agent_delivery_adoptions" (("root_entry_id") ASC, ("entry_id") ASC);

CREATE INDEX "idx_agent_delivery_adoptions_state" ON "agent_delivery_adoptions" (("agent_id") ASC, ("session_key") ASC, ("dispatch_state") ASC);

CREATE INDEX "idx_agent_effect_op_entries_root" ON "agent_effect_operation_entries" (("root_entry_id") ASC, ("op_id") ASC);

CREATE INDEX "idx_agent_effect_risk_decisions_consumed_by" ON "agent_effect_risk_decisions" (("consumed_by_op_id") ASC NULLS FIRST);

CREATE INDEX "idx_agent_effect_risk_decisions_op" ON "agent_effect_risk_decisions" (("op_id") ASC, ("decision") ASC, ("for_pending_action_id") ASC NULLS FIRST, ("for_payload_digest_sha256") ASC NULLS FIRST);

CREATE INDEX "idx_agent_staged_delivery_inputs_turn" ON "agent_staged_delivery_inputs" (("turn_run_id") ASC);

CREATE UNIQUE INDEX "idx_session_transition_journal_pending" ON "session_transition_journal" (("agent_id") ASC, ("session_key") ASC) WHERE ("status" = 'pending');

ALTER TABLE "agent_effect_operation_entries" ADD FOREIGN KEY ("op_id") REFERENCES "agent_effect_operations" ("op_id") ON UPDATE NO ACTION ON DELETE CASCADE NOT DEFERRABLE;

ALTER TABLE "agent_effect_operations" ADD FOREIGN KEY ("turn_run_id") REFERENCES "agent_turn_effect_inventory" ("turn_run_id") ON UPDATE NO ACTION ON DELETE CASCADE NOT DEFERRABLE;

ALTER TABLE "agent_effect_risk_decisions" ADD FOREIGN KEY ("op_id") REFERENCES "agent_effect_operations" ("op_id") ON UPDATE NO ACTION ON DELETE CASCADE NOT DEFERRABLE;

ALTER TABLE "agent_interrupted_obligation_dimensions" ADD FOREIGN KEY ("entry_id") REFERENCES "agent_interrupted_obligations" ("entry_id") ON UPDATE NO ACTION ON DELETE CASCADE NOT DEFERRABLE;
