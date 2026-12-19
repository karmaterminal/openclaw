-- Frozen retired continuation DDL (state v43); the owner supplies search_path and the transaction.

CREATE TABLE "continuation_payload_transfers" (
  "attachment_id" text COLLATE "C" NOT NULL,
  "transfer_intent_id" text COLLATE "C" NOT NULL,
  "owner_key" text COLLATE "C" NOT NULL,
  "authorized_holder_ids_json" text COLLATE "C" NOT NULL,
  "target_record_id" text COLLATE "C",
  "updated_at" bigint NOT NULL,
  PRIMARY KEY ("attachment_id")
);

CREATE TABLE "delivery_adoption_receipts" (
  "entry_id" text COLLATE "C" NOT NULL,
  "agent_id" text COLLATE "C" NOT NULL,
  "session_key" text COLLATE "C" NOT NULL,
  "owner_lineage_id" text COLLATE "C" NOT NULL,
  "authority_epoch" bigint NOT NULL,
  "adopted_session_id" text COLLATE "C" NOT NULL,
  "adopted_lifecycle_revision" text COLLATE "C" NOT NULL,
  "adopted_by_run_id" text COLLATE "C" NOT NULL,
  "adopted_at" bigint NOT NULL,
  PRIMARY KEY ("entry_id")
);

CREATE TABLE "session_owner_heads" (
  "agent_id" text COLLATE "C" NOT NULL,
  "session_key" text COLLATE "C" NOT NULL,
  "owner_lineage_id" text COLLATE "C" NOT NULL,
  "authority_epoch" bigint NOT NULL DEFAULT 1,
  "current_session_id" text COLLATE "C" NOT NULL,
  "current_lifecycle_revision" text COLLATE "C" NOT NULL,
  "agent_recipient_epoch" text COLLATE "C",
  "updated_at" bigint NOT NULL,
  PRIMARY KEY ("agent_id", "session_key")
);

CREATE TABLE "session_owner_lineage_edges" (
  "edge_id" text COLLATE "C" NOT NULL,
  "agent_id" text COLLATE "C" NOT NULL,
  "session_key" text COLLATE "C" NOT NULL,
  "from_session_id" text COLLATE "C" NOT NULL,
  "from_lifecycle_revision" text COLLATE "C" NOT NULL,
  "to_session_id" text COLLATE "C" NOT NULL,
  "to_lifecycle_revision" text COLLATE "C" NOT NULL,
  "owner_lineage_id" text COLLATE "C" NOT NULL,
  "authority_epoch" bigint NOT NULL,
  "kind" text COLLATE "C" NOT NULL,
  "created_at" bigint NOT NULL,
  PRIMARY KEY ("edge_id"),
  CHECK (("kind" IN ('compaction', 'runtime_swap', 'handover', 'reset', 'delete')))
);

CREATE TABLE "session_owner_lineage_members" (
  "agent_id" text COLLATE "C" NOT NULL,
  "session_key" text COLLATE "C" NOT NULL,
  "session_id" text COLLATE "C" NOT NULL,
  "lifecycle_revision" text COLLATE "C" NOT NULL,
  "owner_lineage_id" text COLLATE "C" NOT NULL,
  "authority_epoch" bigint NOT NULL,
  "created_at" bigint NOT NULL,
  PRIMARY KEY ("agent_id", "session_key", "session_id", "lifecycle_revision")
);

CREATE TABLE "session_owner_transition_intents" (
  "agent_id" text COLLATE "C" NOT NULL,
  "session_key" text COLLATE "C" NOT NULL,
  "intent_id" text COLLATE "C" NOT NULL,
  "kind" text COLLATE "C" NOT NULL,
  "predecessor_lineage_id" text COLLATE "C" NOT NULL,
  "predecessor_session_id" text COLLATE "C" NOT NULL,
  "predecessor_lifecycle_revision" text COLLATE "C" NOT NULL,
  "predecessor_authority_epoch" bigint NOT NULL,
  "created_at" bigint NOT NULL,
  PRIMARY KEY ("agent_id", "session_key"),
  CHECK (("kind" IN ('compaction', 'runtime_swap', 'handover', 'reset', 'delete'))),
  UNIQUE ("intent_id")
);

CREATE INDEX "idx_delivery_adoption_receipts_owner" ON "delivery_adoption_receipts" (("agent_id") ASC, ("session_key") ASC, ("owner_lineage_id") ASC, ("adopted_at") ASC);

CREATE INDEX "idx_session_owner_lineage_members_owner" ON "session_owner_lineage_members" (("agent_id") ASC, ("session_key") ASC, ("owner_lineage_id") ASC);

-- Frozen retired continuation DDL (state v43); the owner supplies search_path and the transaction.

CREATE TABLE "continuation_records" (
  "record_id" text COLLATE "C" NOT NULL,
  "kind" text COLLATE "C" NOT NULL,
  "owner_session_key" text COLLATE "C" NOT NULL,
  "chain_id" text COLLATE "C",
  "revision" bigint NOT NULL,
  "status" text COLLATE "C" NOT NULL,
  "phase" text COLLATE "C",
  "failure_reason" text COLLATE "C",
  "cancel_requested_at" bigint,
  "created_at" bigint NOT NULL,
  "updated_at" bigint NOT NULL,
  "ended_at" bigint,
  "due_at" bigint,
  "state_json" text COLLATE "C" NOT NULL,
  "spawn_attempts_json" text COLLATE "C" NOT NULL DEFAULT '[]',
  "handoff_json" text COLLATE "C",
  "rollback_of" text COLLATE "C",
  "attachment_id" text COLLATE "C",
  "terminal_notice_pending" text COLLATE "C",
  "owner_lineage_id" text COLLATE "C",
  "obligation_state" text COLLATE "C",
  PRIMARY KEY ("record_id"),
  CHECK ((char_length("record_id") > 0)),
  CHECK (("kind" IN ('work', 'delegate', 'post_compaction'))),
  CHECK ((char_length("owner_session_key") > 0)),
  CHECK ("chain_id" IS NULL OR ("kind" = 'work')),
  CHECK (("revision" >= 0)),
  CHECK (("status" IN ('queued', 'running', 'succeeded', 'failed', 'cancelled'))),
  CHECK ("terminal_notice_pending" IS NULL OR ("terminal_notice_pending" IN ('retry-exhausted', 'delegate-spawn-interrupted'))),
  CHECK (((("status" IN ('succeeded', 'failed', 'cancelled'))) = ("ended_at" IS NOT NULL))),
  CHECK ("attachment_id" IS NULL OR ("status" IN ('queued', 'running')))
);

CREATE INDEX "idx_continuation_records_due" ON "continuation_records" (("status") ASC, ("kind") ASC, ("due_at") ASC NULLS FIRST);

CREATE INDEX "idx_continuation_records_owner" ON "continuation_records" (("owner_session_key") ASC, ("kind") ASC, ("status") ASC);

-- Frozen retired continuation DDL (state v43); the owner supplies search_path and the transaction.

CREATE TABLE "continuation_fold_cohorts" (
  "cohort_id" text COLLATE "C" NOT NULL,
  "owner_session_key" text COLLATE "C" NOT NULL,
  "amount" bigint NOT NULL,
  "origin" text COLLATE "C" NOT NULL,
  "state" text COLLATE "C" NOT NULL,
  "payer" text COLLATE "C",
  "target_session_id" text COLLATE "C",
  "target_chain_id" text COLLATE "C",
  "created_at" bigint NOT NULL,
  "updated_at" bigint NOT NULL,
  PRIMARY KEY ("cohort_id"),
  CHECK ((char_length("cohort_id") > 0)),
  CHECK ((char_length("owner_session_key") > 0)),
  CHECK (("amount" > 0)),
  CHECK (("origin" IN ('event', 'unidentified'))),
  CHECK (("state" IN ('unpaid', 'paying', 'held', 'paid'))),
  CHECK (((("state" = 'unpaid')) = ("payer" IS NULL)))
);

-- Frozen retired continuation DDL (state v43); the owner supplies search_path and the transaction.

CREATE TABLE "continuation_fold_cohort_members" (
  "record_id" text COLLATE "C" NOT NULL,
  "cohort_id" text COLLATE "C" NOT NULL,
  "record_revision" bigint NOT NULL,
  PRIMARY KEY ("record_id", "cohort_id"),
  CHECK (("record_revision" >= 0))
);

CREATE INDEX "idx_continuation_fold_cohort_members_cohort" ON "continuation_fold_cohort_members" (("cohort_id") ASC, ("record_id") ASC);

ALTER TABLE "continuation_fold_cohort_members" ADD FOREIGN KEY ("cohort_id") REFERENCES "continuation_fold_cohorts" ("cohort_id") ON UPDATE NO ACTION ON DELETE CASCADE NOT DEFERRABLE;

ALTER TABLE "continuation_fold_cohort_members" ADD FOREIGN KEY ("record_id") REFERENCES "continuation_records" ("record_id") ON UPDATE NO ACTION ON DELETE CASCADE NOT DEFERRABLE;

-- Frozen retired continuation DDL (state v43); the owner supplies search_path and the transaction.

CREATE TABLE "continuation_fold_cohort_targets" (
  "cohort_id" text COLLATE "C" NOT NULL,
  "target_lifecycle_revision" text COLLATE "C",
  "amount_unknown" bigint NOT NULL DEFAULT 0,
  "target_agent_id" text COLLATE "C",
  PRIMARY KEY ("cohort_id"),
  CHECK (("amount_unknown" IN (0, 1)))
);

ALTER TABLE "continuation_fold_cohort_targets" ADD FOREIGN KEY ("cohort_id") REFERENCES "continuation_fold_cohorts" ("cohort_id") ON UPDATE NO ACTION ON DELETE CASCADE NOT DEFERRABLE;
