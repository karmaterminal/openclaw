# Continuation Same-Owner Lineage and Atomic Settlement

**Status:** Proposed — Revision 15 (Round 6 design-first gate — text-only fixup after **Astra DZ14 APPROVE**; folds DZ14 manifest + 🍃 L632 word + 🌫 `execution_boot_epoch` boundary & L673 ordering — **no Class A product code until prince reads complete; Class B fixture-only commit `3dec6e6729` / `08203105ed` APPROVED by DZ4**)
**Scope:** Resolves Class A recurring findings from Astra C9 (F1–F6), C10 (F1–F6), and C11 (F1, F2, F3, F5, F6) under the Round 4 Rule A, Round 5 Design Constraint, and the Round 6 GATES scope ruling:
- **GATES Contract:** Exact-once **durable prompt adoption** + automatic same-owner carry ONLY for positively never-dispatched (`not_sent`) staged inputs + an **operation-level write-ahead effect ledger** with **runner-assigned `(turn_run_id, seq)` invocation keys**, **enforced restart no-resume fencing**, **immutable `agent_pending_blocked_actions` (bound by frozen SHA-256 digest of route + target + payload + affected members)**, and **runner-owned per-action contributor sets** + a **durable, OPEN, owner-inspectable interrupted obligation per entry**. **No automatic resume/resend of uncertain execution in this release** (scoped to the §10 follow-up issue).

---

## 1. Problem Statement and North Star

Continuation obligations (queued elections, claimed delegates, post-compaction handoffs, owed terminal notices, and child return deliveries) currently rely on **session-occurrence equality** (`isSameSessionOccurrence(entry, expectedRequesterOccurrence)`) checked via a **cross-database pre-check** (`assertBeforeCommit` reading `session_nodes` in `openclaw-agent.sqlite` before opening `openclaw-state.sqlite`).

That design failed across three review rounds for five structural reasons:
1. **C11 F1 — Routine same-owner compaction breaks delivery:** `acceptCompactionSuccessor` (`src/agents/embedded-agent-runner/compaction-successor.ts:196`) rotates `(sessionId, lifecycleRevision)` for the *same* owner. Checking exact occurrence equality without a durable lineage graph turns an unadopted interrupted notice into a dead-lettered, payload-less `failed_receipt` (`0/1` events, `0/1` pending).
2. **C11 F2 — Cross-DB TOCTOU (`openclaw-agent.sqlite` vs `openclaw-state.sqlite`):** `session_nodes`, `session_recipient_authority`, and `transcript_events` live in `openclaw-agent.sqlite` (`openclaw-agent-schema.sql:16,191,467`), whereas `delivery_queue_entries`, `subagent_runs`, and `continuation_records` live in `openclaw-state.sqlite` (`openclaw-state-schema.sql:1585,1671,1764`). Neither `assertBeforeCommit` nor a state-DB-only check after an agent-DB head commit serializes the two stores.
3. **C11 F3 — Rolled-back child with durable `succeeded` handoff:** `delegate-dispatch.ts:856-885` commits `status = 'succeeded'` and `handoff.target = 'subagent_runs'` before `params.persistChainState` and `result.confirmAccepted()`. Reordering without explicit compensation/forward-repair also opens the inverse cut (persisted plan with refused/uncertain confirmation).
4. **C11 F5 — Post-commit payload transfer failure:** `transferContinuationCustodyPayloadOwnership` (`custody-payload-store.ts:179-207`) runs after SQLite commits, has no durable convergence state, and treats an already-rewritten file as `foreign`.
5. **C11 F6 — Best-effort refusal label is not a recoverable obligation:** `REFUSED_INTERRUPTED_NOTICE_PHASE` is stamped best-effort on record-backed rows only, and `enqueueQueueEntryInterruptedNotice` (`post-compaction-delegate-acceptance.ts:33-42`) silently drops entries lacking occurrence metadata.

**North Star (Round 5 Design Constraint):**
- Routine same-owner swaps (**compaction rotation, Gateway restart, model/runtime swap**) preserve the prince's intent: the promise follows the continuing head via a **durably recorded same-owner lineage**, delivers **exactly once**, keeps the tree intact, and never lets one lost child cascade to surviving branches.
- Delivery authority **never** falls back to session-key matching, and never binds an unproved legacy row to whichever owner happens to occupy the key at upgrade.
- **Unproved links** retain the obligation recoverably (never a payload-less `failed_receipt` or silent drop).
- **`/reset` Rule A** remains scoped strictly to already-claimed, **unadmitted** delegate records, failed still-owed delegates, and already-queued unadopted delegate interrupted notices (scrub payload immediately, retain non-content custody, fence paused claimants); queued elections, `work` notices, and admitted children remain intact.
- **Genuine authority handover** refuses delivery to the new occupant **before payload exposure** while keeping recoverable custody for the original authorized owner (never erases).

---

## 2. Durable Same-Owner Lineage Schema & Cross-DB Protocol (`openclaw-state.sqlite`)

### 2.1 Tables (`src/state/openclaw-state-schema.sql` & `src/state/openclaw-agent-schema.sql`)

```sql
-- Authoritative current head projection inside openclaw-state.sqlite.
-- Stores both the state-DB monotonic authority_epoch (INTEGER) AND the bound
-- agent-DB recipient-authority epoch UUID string (agent_recipient_epoch TEXT,
-- matching openclaw-agent-schema.sql:191-196) — never comparing unlike types.
-- Deleted sessions remove their session_owner_heads row (tombstoned in edges)
-- so delete/recreate mints a fresh owner_lineage_id cleanly.
CREATE TABLE IF NOT EXISTS session_owner_heads (
  agent_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  owner_lineage_id TEXT NOT NULL,
  current_session_id TEXT NOT NULL,
  current_lifecycle_revision TEXT NOT NULL,
  authority_epoch INTEGER NOT NULL DEFAULT 1,
  agent_recipient_epoch TEXT,
  reset_generation INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, session_key)
);

-- O(1) materialized lineage membership table (zero hop cap: works identically at
-- hop 1, hop 65, or hop 10,000 without chain traversal or operator rescue).
CREATE TABLE IF NOT EXISTS session_owner_lineage_members (
  agent_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  owner_lineage_id TEXT NOT NULL,
  authority_epoch INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  lifecycle_revision TEXT NOT NULL,
  reset_generation INTEGER NOT NULL DEFAULT 0,
  admitted_at INTEGER NOT NULL,
  PRIMARY KEY (
    agent_id,
    session_key,
    owner_lineage_id,
    authority_epoch,
    session_id,
    lifecycle_revision
  )
);

CREATE INDEX IF NOT EXISTS idx_session_owner_lineage_members_lookup
  ON session_owner_lineage_members (agent_id, session_key, owner_lineage_id, session_id, lifecycle_revision);

-- Durable transition-intent fence written in openclaw-state.sqlite BEFORE any
-- writer mutates session_nodes / session_recipient_authority in openclaw-agent.sqlite.
-- to_* columns (including to_authority_epoch) are NULL for delete without successor.
CREATE TABLE IF NOT EXISTS session_owner_transition_intents (
  agent_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  from_owner_lineage_id TEXT NOT NULL,
  from_authority_epoch INTEGER NOT NULL,
  from_session_id TEXT NOT NULL,
  from_lifecycle_revision TEXT NOT NULL,
  to_owner_lineage_id TEXT,
  to_authority_epoch INTEGER,
  to_session_id TEXT,
  to_lifecycle_revision TEXT,
  transition_kind TEXT NOT NULL CHECK (
    transition_kind IN ('compaction', 'restart', 'runtime_swap', 'reset_head', 'handover', 'delete')
  ),
  preserves_same_owner INTEGER NOT NULL CHECK (preserves_same_owner IN (0, 1)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, session_key)
);

-- Agent-DB commit/abort marker in openclaw-agent.sqlite (survives session_nodes delete!).
-- Stores predecessor tuple + transition_kind directly so an agent-only Phase-1 orphan
-- (crash after journal 'pending', before state-DB intent exists) can be scanned and
-- safely aborted or held from openclaw-agent.sqlite alone.
CREATE TABLE IF NOT EXISTS session_transition_journal (
  intent_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  transition_kind TEXT NOT NULL CHECK (
    transition_kind IN ('compaction', 'restart', 'runtime_swap', 'reset_head', 'handover', 'delete')
  ),
  from_session_id TEXT NOT NULL,
  from_lifecycle_revision TEXT NOT NULL,
  from_recipient_epoch TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'aborted')),
  committed_session_id TEXT,
  committed_lifecycle_revision TEXT,
  committed_recipient_epoch TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_session_transition_journal_session
  ON session_transition_journal (agent_id, session_key, status, created_at);

-- Single-adopter lease living in the EXACT SAME openclaw-agent.sqlite DB as
-- transcript_events and agent_delivery_adoptions (no cross-DB lease!).
-- Takeover is a WRITE here (fencing_generation = fencing_generation + 1), and
-- commitDeliveryAdoptionInAgentDatabase executes the lease CAS as the VERY FIRST
-- statement inside BEGIN IMMEDIATE.
CREATE TABLE IF NOT EXISTS agent_delivery_leases (
  entry_id TEXT PRIMARY KEY,
  turn_run_id TEXT NOT NULL,
  fencing_generation INTEGER NOT NULL DEFAULT 1,
  expected_recipient_epoch TEXT,
  leased_until INTEGER NOT NULL
);

-- Private staging table for adopted-but-unsent delivery inputs inside openclaw-agent.sqlite.
-- Keeps unsent old-owner bytes INVISIBLE to ordinary transcript_events / history / archive /
-- successor-prompt readers until the pre-send transition promotes them into transcript_events.
-- Visibility and custody transitions (compaction rebind, Rule-A scrub, handover hold) are
-- enforced atomically by the TRANSITION OWNER in Phase 2, never left to old-sender cleanup.
CREATE TABLE IF NOT EXISTS agent_staged_delivery_inputs (
  entry_id TEXT PRIMARY KEY,
  turn_run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  owner_lineage_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  staged_at INTEGER NOT NULL
);

-- Durable per-turn executor fence in openclaw-agent.sqlite.
-- Checked inside real effect-admission boundaries (pre-send promotion, callable tool
-- execution wrapper, SessionManager durable append writer at session-manager-append.ts:630-657,
-- live channel handoff at deliver-channel.ts:224-248, and recovered sends at
-- delivery-queue-recovery.ts:784-816). Fencing blocks future admissions by old_turn_run_id;
-- already-admitted external operations are tracked in agent_effect_operations below (fence != quiescence).
CREATE TABLE IF NOT EXISTS agent_fenced_turns (
  turn_run_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  fenced_reason TEXT NOT NULL,
  fenced_at INTEGER NOT NULL
);

-- SOLE AUTHORITATIVE adoption receipt + send-state contract inside openclaw-agent.sqlite.
-- Enforces ONE canonical adoption per delivery identity: UNIQUE(entry_id) (PRIMARY KEY)
-- scoped to its owning agent store. Preserves root_entry_id across re-election so replacements
-- inherit the original entry's operation ledger. Separates IMMUTABLE adopted-at identity
-- (owner_lineage_id, recovery_principal_id, authority_epoch, adoption_fencing_generation,
-- adopted_session_id, adopted_lifecycle_revision, adopted_recipient_epoch) from MUTABLE
-- dispatch target (dispatch_target_session_id, dispatch_target_lifecycle_revision,
-- dispatch_target_recipient_epoch).
CREATE TABLE IF NOT EXISTS agent_delivery_adoptions (
  entry_id TEXT PRIMARY KEY,
  root_entry_id TEXT NOT NULL,       -- equals entry_id for original; inherited parent root_entry_id for replacements
  source_record_id TEXT,
  origin_summary_json TEXT NOT NULL, -- original election/source metadata even when source_record_id IS NULL
  adopted_turn_run_id TEXT NOT NULL, -- IMMUTABLE turn_run_id frozen at adoption (used by state-DB projection; NEVER overwritten!)
  execution_turn_run_id TEXT NOT NULL, -- MUTABLE CAS-fenced execution turn_run_id (transferred to fresh executor on W9b not_sent restart)
  execution_turn_generation INTEGER NOT NULL DEFAULT 1, -- monotonic CAS fence for W9b boot transfer (two boot workers -> exactly one wins)
  execution_boot_epoch INTEGER NOT NULL DEFAULT 0, -- monotonic Gateway boot epoch of current executor; boot scan selects ONLY execution_boot_epoch < current_boot_epoch!
  adoption_fencing_generation INTEGER NOT NULL DEFAULT 1,
  dispatch_attempt_seq INTEGER NOT NULL DEFAULT 0,
  agent_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  owner_lineage_id TEXT NOT NULL,
  recovery_principal_id TEXT,        -- canonical identity/recovery reference from admitted-run-operator-authority.types.ts:15-49
  authority_epoch INTEGER NOT NULL,
  adopted_session_id TEXT NOT NULL,
  adopted_lifecycle_revision TEXT NOT NULL,
  adopted_recipient_epoch TEXT,
  dispatch_target_session_id TEXT NOT NULL,
  dispatch_target_lifecycle_revision TEXT NOT NULL,
  dispatch_target_recipient_epoch TEXT,
  transcript_event_seq INTEGER,
  dispatch_state TEXT NOT NULL CHECK (
    dispatch_state IN (
      'not_sent',
      'uncertain',
      'sent_completed',
      'sent_failed',
      'interrupted_open',
      'held_handover_unsent',
      'released_to_owner',
      'resolved_by_owner',
      'cancelled_by_owner',
      'fenced_reset_rule_a',
      'fenced_session_deleted'
    )
  ),
  adopted_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_delivery_adoptions_recovery
  ON agent_delivery_adoptions (dispatch_state, agent_id, session_key);

-- Sealed write-ahead effect inventory per turn in openclaw-agent.sqlite.
-- Owns the monotonic per-turn invocation sequence (next_invocation_seq) assigned by the
-- TURN RUNNER (never taken from model/provider IDs!) and tracks whether any op in this
-- turn ended registered_unknown mid-turn (has_ended_unknown = 1 blocks all further side effects).
CREATE TABLE IF NOT EXISTS agent_turn_effect_inventory (
  turn_run_id TEXT PRIMARY KEY,
  next_invocation_seq INTEGER NOT NULL DEFAULT 1,
  has_ended_unknown INTEGER NOT NULL DEFAULT 0 CHECK (has_ended_unknown IN (0, 1)),
  sealed INTEGER NOT NULL DEFAULT 0 CHECK (sealed IN (0, 1)),
  expected_op_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- Immutable pending blocked replacement actions (distinct from claimed agent_effect_operations!).
-- Recorded when the Release Rule blocks a replacement side effect; freezes the exact route,
-- target, payload bytes (private), affected members, and SHA-256 digest so accept-risk binds
-- strictly to ONE immutable action (changed content or a different action on the same target = blocked!).
CREATE TABLE IF NOT EXISTS agent_pending_blocked_actions (
  pending_action_id TEXT PRIMARY KEY,
  turn_run_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  effect_kind TEXT NOT NULL CHECK (effect_kind IN ('tool', 'child_spawn', 'channel_egress')),
  conflict_scope_key TEXT NOT NULL,
  payload_digest_sha256 TEXT NOT NULL,
  affected_entries_json TEXT NOT NULL,
  private_payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Operation-level write-ahead ledger in openclaw-agent.sqlite covering ALL external
-- side effects (non-allowlisted tool calls, native+ACP child spawns, and each channel
-- egress post/segment + preparation side effects).
-- invocation_key is runner-assigned (<turn_run_id>:<seq>, UNIQUE), NEVER taken from
-- model/provider call IDs. in_flight_active distinguishes an actively executing outer tool
-- (which may legitimately admit a distinct nested child launch) from an op that ended
-- registered_unknown (which sets has_ended_unknown = 1 and terminates further side effects).
CREATE TABLE IF NOT EXISTS agent_effect_operations (
  op_id TEXT PRIMARY KEY,
  invocation_key TEXT NOT NULL UNIQUE, -- runner-assigned <turn_run_id>:<seq>, reused by runner's own in-process retries
  pending_action_id TEXT UNIQUE,       -- NULL for normal claims; non-NULL UNIQUE for re-entered pending blocked actions (exact ONE claim per proposal!)
  turn_run_id TEXT NOT NULL,
  effect_kind TEXT NOT NULL CHECK (effect_kind IN ('tool', 'child_spawn', 'channel_egress')),
  conflict_scope_key TEXT NOT NULL,    -- effect-target metadata (e.g. 'channel:<dest>:<replyTarget>', 'child:<slot>', 'resource:<id>')
  payload_digest_sha256 TEXT NOT NULL, -- frozen digest of route + target + payload + affected members
  egress_idempotency_key TEXT,
  in_flight_active INTEGER NOT NULL DEFAULT 1 CHECK (in_flight_active IN (0, 1)),
  effect_outcome TEXT NOT NULL CHECK (
    effect_outcome IN (
      'not_required',
      'registered_unknown',            -- write-ahead committed before issue; crash here = POSSIBLY ISSUED!
      'confirmed_succeeded',
      'confirmed_failed'               -- ONLY proven downstream failure (never local timeout!)
    )
  ),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (turn_run_id) REFERENCES agent_turn_effect_inventory (turn_run_id) ON DELETE CASCADE
);

-- Immutable append-only risk-acceptance / abandonment decisions per operation.
-- Never overwrites prior decisions or effect_outcome: 'abandoned' keeps blocking AND revokes
-- any unconsumed accepted_risk grants (revoked_by_decision_id); 'accepted_risk' is a ONE-SHOT
-- grant bound to an IMMUTABLE pending action (for_pending_action_id + for_payload_digest_sha256)
-- and atomically consumed by exactly one replacement op (consumed_by_op_id).
CREATE TABLE IF NOT EXISTS agent_effect_risk_decisions (
  decision_id TEXT PRIMARY KEY,
  op_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('accepted_risk', 'abandoned')),
  decided_by_principal_id TEXT NOT NULL,
  for_pending_action_id TEXT,          -- required for accepted_risk: exact immutable pending_action_id
  for_payload_digest_sha256 TEXT,      -- required for accepted_risk: exact frozen content+target+members digest
  consumed_by_op_id TEXT,              -- atomically set to new op_id on single use (NULL until consumed)
  revoked_by_decision_id TEXT,         -- atomically set by a later 'abandoned' decision iff still unconsumed (NULL otherwise)
  created_at INTEGER NOT NULL,
  FOREIGN KEY (op_id) REFERENCES agent_effect_operations (op_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_agent_effect_risk_decisions_op
  ON agent_effect_risk_decisions (op_id, decision, for_pending_action_id, for_payload_digest_sha256);

-- Single authoritative consume-all receipt relation (inverse of consumed_by_op_id -> new_op_id):
-- avoids dual-write drift with a separate join table.
CREATE INDEX IF NOT EXISTS idx_agent_effect_risk_decisions_consumed_by
  ON agent_effect_risk_decisions (consumed_by_op_id);

-- Explicit op -> affected-entry mapping for singletons and batched turns.
CREATE TABLE IF NOT EXISTS agent_effect_operation_entries (
  op_id TEXT NOT NULL,
  root_entry_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  PRIMARY KEY (op_id, entry_id),
  FOREIGN KEY (op_id) REFERENCES agent_effect_operations (op_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_agent_effect_op_entries_root
  ON agent_effect_operation_entries (root_entry_id, op_id);

-- Durable, OPEN, owner-inspectable interrupted obligations PER ENTRY (including every member
-- of a batched wake) in openclaw-agent.sqlite. Survives restart + compaction, is discoverable
-- even if notification delivery fails, and reconstructible WITHOUT state-DB projection.
CREATE TABLE IF NOT EXISTS agent_interrupted_obligations (
  entry_id TEXT PRIMARY KEY,
  source_record_id TEXT,
  origin_summary_json TEXT NOT NULL,
  turn_run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  owner_lineage_id TEXT NOT NULL,
  recovery_principal_id TEXT,
  authority_epoch INTEGER NOT NULL,
  last_proven_stage TEXT NOT NULL CHECK (
    last_proven_stage IN (
      'adopted_staged',
      'promoted_to_transcript',
      'dispatch_initiated',
      'tool_call_persisted_result_missing',
      'run_terminal_recorded',
      'egress_pending'
    )
  ),
  known_effects_json TEXT NOT NULL DEFAULT '{}',
  disposition TEXT NOT NULL DEFAULT 'open_interrupted' CHECK (
    disposition IN ('open_interrupted', 're_elected_new_entry', 'resolved_by_owner', 'cancelled_by_owner')
  ),
  replacement_entry_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Normalized child table enforcing valid unproven dimensions via a real SQLite CHECK
-- constraint (plus writer invariant requiring >= 1 dimension row in the same BEGIN IMMEDIATE
-- transaction; rejects empty sets and invalid dimension names/typos atomically).
CREATE TABLE IF NOT EXISTS agent_interrupted_obligation_dimensions (
  entry_id TEXT NOT NULL,
  dimension TEXT NOT NULL CHECK (
    dimension IN ('dispatch', 'turn_progress', 'tool_effect', 'egress')
  ),
  PRIMARY KEY (entry_id, dimension),
  FOREIGN KEY (entry_id) REFERENCES agent_interrupted_obligations (entry_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_agent_interrupted_obligations_owner
  ON agent_interrupted_obligations (agent_id, session_key, owner_lineage_id, disposition);

-- Append-only durable transition audit log in openclaw-state.sqlite.
CREATE TABLE IF NOT EXISTS session_owner_lineage_edges (
  edge_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  from_owner_lineage_id TEXT NOT NULL,
  from_authority_epoch INTEGER NOT NULL,
  from_session_id TEXT NOT NULL,
  from_lifecycle_revision TEXT NOT NULL,
  to_owner_lineage_id TEXT,
  to_authority_epoch INTEGER,
  to_session_id TEXT,
  to_lifecycle_revision TEXT,
  transition_kind TEXT NOT NULL CHECK (
    transition_kind IN ('compaction', 'restart', 'runtime_swap', 'reset_head', 'handover', 'delete')
  ),
  preserves_same_owner INTEGER NOT NULL CHECK (preserves_same_owner IN (0, 1)),
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_session_owner_lineage_edges_from_tuple
  ON session_owner_lineage_edges (
    agent_id,
    session_key,
    from_owner_lineage_id,
    from_authority_epoch,
    from_session_id,
    from_lifecycle_revision
  );

-- State-DB mirror of settled adoption receipts (populated idempotently from
-- openclaw-agent.sqlite's authoritative agent_delivery_adoptions table when
-- settling delivery_queue_entries.status = 'completed').
CREATE TABLE IF NOT EXISTS delivery_adoption_receipts (
  entry_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  adopted_by_run_id TEXT NOT NULL,
  adopted_owner_lineage_id TEXT NOT NULL,
  adopted_session_id TEXT NOT NULL,
  adopted_lifecycle_revision TEXT NOT NULL,
  adopted_authority_epoch INTEGER NOT NULL,
  adopted_at INTEGER NOT NULL
);

-- Durable convergent payload-ownership intents (closes C11 F5 across multi-hop A->B->C).
-- Uses explicit monotonic transfer_intent_id (UUIDv7) and authorized_holder_ids_json
-- (exact provenance set of departed + current holders for this attachment_id, never
-- trusting arbitrary non-live recordIds); target_record_id is NULL iff surviving == 0.
CREATE TABLE IF NOT EXISTS continuation_payload_transfers (
  attachment_id TEXT PRIMARY KEY,
  transfer_intent_id TEXT NOT NULL,
  owner_key TEXT NOT NULL,
  authorized_holder_ids_json TEXT NOT NULL,
  target_record_id TEXT,
  updated_at INTEGER NOT NULL
);
```

### 2.2 Columns on Existing Tables & `obligation_state` Discriminator

- `transcript_events` (`openclaw-agent.sqlite`, added via paired agent-DB migration):
  - `owner_lineage_id TEXT` (nullable for pre-migration legacy rows; populated on all newly promoted continuation turns; legacy untagged rows are NEVER assigned to a post-handover occupant).
  - Note: `lifecycleRevision` is read inside the agent-DB transaction from the canonical stored session entry on `session_nodes` (not assumed to be a separate promoted column on `session_nodes`).
- `continuation_records`:
  - `owner_lineage_id TEXT` (nullable only for pre-migration legacy rows; populated on all new creates/claims — **never** synthesized from today's occupant at upgrade)
  - `origin_authority_epoch INTEGER`
  - `origin_reset_generation INTEGER` (`reset_generation` when the election was created)
  - `claim_reset_generation INTEGER` (`reset_generation` when the delegate was **claimed** — kept distinct from `origin_reset_generation` so a queued election that legally survived `/reset` and is claimed *after* `/reset` gets the post-reset `claim_reset_generation` and is NOT revoked by Rule A!)
  - `obligation_state TEXT` (`'owed' | 'enqueued_for_adoption' | 'held_unproved' | 'held_handover' | 'held_reset_released' | 'interrupted_open' | 'settled' | 'refused'`).
  - **Enqueue vs Adoption distinction:** Handing custody from `continuation_records` to `delivery_queue_entries` in §5.1 sets `obligation_state = 'enqueued_for_adoption'` (**NOT** `'settled'`!). Only projecting a confirmed terminal `agent_delivery_adoptions` receipt moves the obligation to `'settled'` (while an uncertain/interrupted receipt projects to `'interrupted_open'`, and a pre-send fenced receipt projects to `'held_reset_released'` or `'held_handover'`).
  - **Invariant:** `obligation_state` is **THE authoritative discriminator** for held/open vs terminal visibility AND pruning (`custody-store.worker.ts:527-535` MUST exclude ALL open/held states via the single canonical predicate `obligation_state IN ('owed', 'enqueued_for_adoption', 'held_reset_released', 'held_unproved', 'held_handover', 'interrupted_open')` from terminal pruning, regardless of whether `status` is `'running'` or `'failed'`).
- `delivery_queue_entries` (typed envelope in `src/infra/session-delivery-queue-codec.ts`):
  - `expectedOwnerLineage?: { ownerLineageId: string; sessionId: string; lifecycleRevision: string; authorityEpoch: number; resetGeneration: number }`
  - `deliveryHoldReason?: 'reset_hold' | 'lineage_unproved' | 'handover_held' | 'transition_in_flight'` (row remains `status = 'pending'`, recoverable; `lineage_unproved` and `handover_held` **never expire into payload loss**).

### 2.3 Cross-DB Head Transition Protocol (Durable Intent Fence + `session_transition_journal` + Exclusive Recovery)

Every head- or authority-mutating writer installs Phase 1 **at the pre-commit owner** (e.g. `session-reset-service.ts:981-999` BEFORE the lifecycle commit, NOT in post-commit `session-init-reset-cleanup.ts:15-22,40`):

1. **Phase 1 — Advance `session_transition_journal` (`status = 'pending'`) in `openclaw-agent.sqlite` FIRST (`BEGIN IMMEDIATE`), then write the mirror intent into `openclaw-state.sqlite`'s `session_owner_transition_intents`:**
   - **Agent-DB-first revocation fence:** Every revoking/transitioning writer (`/reset`, handover, compaction, delete) writes `(intent_id, agent_id, session_key, transition_kind, from_session_id, from_lifecycle_revision, from_recipient_epoch, 'pending', NULL, NULL, NULL, now)` into `openclaw-agent.sqlite`'s `session_transition_journal` **FIRST**, so no adopter in `openclaw-agent.sqlite` can ever append after a revoking writer starts.
   - Then verify `session_owner_heads` matches `(from_owner_lineage_id, from_authority_epoch, from_session_id, from_lifecycle_revision)` and insert into `session_owner_transition_intents` (`openclaw-state.sqlite` `BEGIN IMMEDIATE`). *(If a paused writer inserts this state mirror **after** `reconcileTransitionIntents` already aborted the agent-only orphan, Phase 2 refuses on `WHERE status = 'pending'` and the refused writer — or the next state-intent scan observing `status = 'aborted'` — deletes that exact state mirror conditionally on `intent_id`.)*
   - **Cross-process fence guarantee:** Both DBs visibly fence the session (`session_transition_journal.status = 'pending'` in agent DB AND `session_owner_transition_intents` in state DB) before `session_nodes` mutates. Every consumer in any process observes the fence and refuses cleanly.
2. **Phase 2 — Commit `openclaw-agent.sqlite` (`BEGIN IMMEDIATE`) requiring exact `status = 'pending'` ownership + Transition-Owner Enforcement of Staged Unsent Inputs (written INSIDE the agent mutation transaction, NOT in the caller's `onCommitted` observer at `compaction-successor.ts:243-269`):**
   - Inside `openclaw-agent.sqlite`'s `BEGIN IMMEDIATE` transaction, require **exact `status = 'pending'` ownership**: `SELECT 1 FROM session_transition_journal WHERE intent_id = ? AND status = 'pending'` (NOT merely absence of `'aborted'`! If missing or `'aborted'`, **fail atomically without mutating `session_nodes`**).
   - Mutate/delete `session_nodes` / `session_recipient_authority` AND update `session_transition_journal SET status = 'committed', committed_session_id = ..., committed_lifecycle_revision = ..., committed_recipient_epoch = ... WHERE intent_id = ? AND status = 'pending'`.
   - **Transition-owner enforcement of adopted-but-unsent staged inputs (`agent_delivery_adoptions WHERE dispatch_state = 'not_sent'` for `(agent_id, session_key)`), inside this SAME Phase 2 transaction (NOT left to old-sender cleanup!):**
     - **Ordinary same-owner compaction / runtime swap (only when `dispatch_state = 'not_sent'`, i.e. positive proof of never-dispatched):** Rebind ONLY the mutable dispatch target on the **same canonical `agent_delivery_adoptions(entry_id)` row** (`dispatch_target_session_id = committed_session_id`, `dispatch_target_lifecycle_revision = committed_lifecycle_revision`, `dispatch_target_recipient_epoch = committed_recipient_epoch`, leaving immutable `adopted_*` columns untouched!) so automatic forward carry executes on the continuing head without altering the adopted-at receipt identity.
     - **`/reset` head swap:**
       - For **unadmitted delegate notices of `from_owner_lineage_id` (Rule A):** Atomically **delete** the staged payload from `agent_staged_delivery_inputs` and set `dispatch_state = 'fenced_reset_rule_a'` inside Phase 2 (zero old-owner bytes ever become readable in `transcript_events`, even if the old sender never wakes up!).
       - For **surviving `work_notice` / `admitted_return` staged inputs (`dispatch_state = 'not_sent'`):** Rebind `dispatch_target_*` to the post-reset continuing head `(committed_session_id, committed_lifecycle_revision, committed_recipient_epoch)` so they are NOT stranded by `/reset`!
     - **Genuine authority handover:** Atomically set `dispatch_state = 'held_handover_unsent'` inside Phase 2 (keeping the staged payload private in `agent_staged_delivery_inputs` under `owner_lineage_id = old_owner`, **never** promoted into `transcript_events` -> zero bytes readable by the replacement owner, even before the old sender resumes or across cold restart!). **Single isolation mechanism for ALL already-promoted old-lineage `transcript_events` rows (whether `dispatch_state` is `'uncertain'`, `'interrupted_open'`, or terminal):** Every handover Phase 2 **rotates `session_nodes.current_session_id` to a fresh `session_id`** for the new occupant (so the new occupant's session transcript starts empty with 0 old-owner rows), AND every `transcript_events` row carries `owner_lineage_id` filtered (`WHERE owner_lineage_id = current_owner_lineage_id`) by **EVERY** transcript/archive reader: `SessionManager.openAsync`, `chat.history`, compaction prompt builder, AND `src/gateway/session-transcript-archive-reader.ts:71-76,90-110` (denying explicitly addressed old archives to replacement occupants while preserving the historical owner's access to evidence) across restarts.
     - **Delete:** Atomically delete staged inputs for `from_owner_lineage_id` and mark `dispatch_state = 'fenced_session_deleted'` (distinct from `fenced_reset_rule_a`!).
3. **Phase 3 — Conditional finalization in `openclaw-state.sqlite` (`BEGIN IMMEDIATE`):**
   - Execute `DELETE FROM session_owner_transition_intents WHERE agent_id = ? AND session_key = ? AND intent_id = ? AND from_owner_lineage_id = ? AND from_authority_epoch = ?` (**conditional on exact `intent_id` AND predecessor**). If `changes === 0`, return idempotently without mutating `session_owner_heads`.
   - Insert the audit row into `session_owner_lineage_edges`.
   - If `transition_kind === 'delete'`: **delete** the `session_owner_heads` row (tombstoned in edges so a later recreate mints a fresh `owner_lineage_id`), cancel non-handed-off `continuation_records` belonging to `from_owner_lineage_id`, leave permanent `succeeded` `subagent_runs` handoffs immutable (children stopped at `subagent_runs`), and dead-letter pending queue entries for `from_owner_lineage_id`.
   - Else: insert `(to_owner_lineage_id, to_authority_epoch, actual_session_id, actual_lifecycle_revision, next_reset_generation)` into `session_owner_lineage_members` and update `session_owner_heads` (recording `agent_recipient_epoch = actual_recipient_epoch_uuid`).
   - If `transition_kind === 'reset_head'`: in the **same `BEGIN IMMEDIATE` transaction**, apply Rule A scrub **ONLY to records and queued `continuation-spawn-interrupted:` entries whose `owner_lineage_id === from_owner_lineage_id`** (NEVER scrubbing a prior owner's `handover_held` debt when a new occupant resets the same session key!).

**Automatic Crash Recovery (`reconcileTransitionIntents`, scanning BOTH `session_owner_transition_intents` AND `openclaw-agent.sqlite`'s `session_transition_journal WHERE status = 'pending'` to catch agent-only Phase-1 orphans!):**
Runs at startup (`runContinuationCustodyBoot`) AND lazily when a consumer encounters `{ kind: "transition_in_flight" }` after the writer's lease expires:
1. Acquire `BEGIN IMMEDIATE` on `openclaw-agent.sqlite` (exclusive serialization with any paused Phase 2 writer) and inspect BOTH:
   - any state-DB `session_owner_transition_intents` row by exact `intent_id`, AND
   - any **agent-only Phase-1 orphan** in `session_transition_journal WHERE status = 'pending'` that has no state-DB intent (crash after agent journal `'pending'`, before state intent was written — using the journal row's own `(from_session_id, from_lifecycle_revision, from_recipient_epoch, transition_kind)`!).
2. Branch on the journal row for `intent_id`:
   - **Branch A — Row exists with `status = 'committed'`:** Phase 2 committed before crash -> release agent DB and execute **Phase 3 conditionally on `(intent_id, from_owner_lineage_id, from_authority_epoch)`** using the exact `(committed_session_id, committed_lifecycle_revision, committed_recipient_epoch)` from `session_transition_journal`. Routine proved compaction/rotation finishes **automatically with zero operator intervention**.
   - **Branch B — Row exists with `status = 'aborted'` (crash after prior recovery committed `'aborted'`, before deleting state intent):** Release agent DB and execute **ONLY the conditional state-DB cleanup** (`DELETE FROM session_owner_transition_intents WHERE agent_id = ? AND session_key = ? AND intent_id = ? AND from_owner_lineage_id = ? AND from_authority_epoch = ?`) — **never** infer or publish a successor!
   - **Branch C — No journal row exists OR row has `status = 'pending'` (including agent-only Phase-1 orphans!):** Check BOTH `session_nodes.(current_session_id, lifecycle_revision)` AND `session_recipient_authority.epoch` against `(from_session_id, from_lifecycle_revision, from_recipient_epoch)` **FIRST** (covering same-occurrence authority changes!):
     - **Unexpected third incarnation (session tuple OR bound recipient epoch no longer matches predecessor):** Takes precedence! Do NOT abort-and-clear back to the stale predecessor; keep obligations fenced as `held_unproved` (fail-closed; never synthesize an edge by key matching).
     - **Predecessor intact (both session tuple AND bound recipient epoch still match):** Inside this same `openclaw-agent.sqlite` `BEGIN IMMEDIATE` transaction, upsert `(intent_id, ..., 'aborted', NULL, NULL, NULL, now)` into `session_transition_journal` and commit! Any paused Phase 2 writer waking up later sees `'aborted'` and fails atomically. Only AFTER that abort commits, execute the conditional state-DB delete (if a state-DB intent row existed).

### 2.4 Summary of Lineage Writers

| Writer | Exact Pre-Commit Source Location | `transition_kind` | `preserves_same_owner` | Notes |
|---|---|---|---|---|
| Initial session bind (first use) | `custody-store.worker.ts` (verified against `session_nodes` + `session_recipient_authority`; no pre-existing head) | *(seed)* | — | Mints `owner_lineage_id` (UUIDv7), `authority_epoch = 1`, `reset_generation = 0`, binds `agent_recipient_epoch` UUID, inserts initial member row. |
| Compaction rotation | `acceptCompactionSuccessor` (`src/agents/embedded-agent-runner/compaction-successor.ts:196`) | `'compaction'` | `1` | 3-phase intent protocol across `cli-compaction.ts:526`, `compaction-runtime.ts:600`, `compact.queued-execution.ts:420`; Phase 2 records actual committed `lifecycleRevision` in `session_transition_journal`. |
| Restart recovery | `runContinuationCustodyBoot` (`src/auto-reply/continuation/custody-boot.ts`) | `'restart'` | `1` | Runs `reconcileTransitionIntents` first; confirms unchanged head (no-op); runs automatic provable legacy rebinding (§2.5); never manufactures edges from names. |
| Model / runtime swap | Model/runtime patches that do NOT mutate `session_nodes.(sessionId, lifecycleRevision)` are lineage no-ops; any future head-rotating swap MUST use the 3-phase `'runtime_swap'` intent protocol. | `'runtime_swap'` | `1` | Distinguishes unchanged head from proved successor. |
| `/reset` and `/new` | **Pre-commit owner:** `session-reset-service.ts:981-999` (NOT post-commit `session-init-reset-cleanup.ts:15-22,40`), finalizing via `retireReplacedHeadContinuations` (`session-reset.ts:196`) | `'reset_head'` | `1` *(queued/admitted)* / `reset_generation + 1` *(revokes unadmitted claims of `from_owner_lineage_id`)* | Phase 3 atomically scrubs unadmitted delegate claims, failed owed delegates, AND queued unadopted delegate interrupted notices scoped to `from_owner_lineage_id` only. |
| Authority handover / owner reassignment / member removal / visibility narrowing | `session-accessor.sqlite-owner.ts:142-186`, `session-sharing-store.native.ts:303-305`, `session-accessor.sqlite-entry-mutation.ts:118-135`, `session-recipient-authority*.ts` | `'handover'` | `0` | 3-phase intent protocol; mints **new** `owner_lineage_id`, increments `authority_epoch`, binds new `agent_recipient_epoch` UUID, AND **rotates `session_nodes.current_session_id`** to a fresh `session_id` so the new occupant never reads promoted old-owner transcript rows (with archive metadata recording `owner_lineage_id` for `session-transcript-archive-reader.ts`). |
| Session delete | `session-accessor.sqlite-entry-store.ts:91` -> `cancelSessionContinuations` (`session-reset.ts:185`) | `'delete'` | `0` | 3-phase intent protocol (`to_* = NULL`, journal row survives delete); Phase 3 deletes `session_owner_heads` row and cancels non-handed-off records of `from_owner_lineage_id`. |

### 2.5 Schema Version, Upgrade Admission, Backfill, and Automatic Provable Legacy Rebinding

- **Exact admitted preimages (refuse ambiguous/partial/undeployed stores BEFORE writes):**
  - Deployed baseline `f9fcd3a5dd9c1c0eb6ad55c5b8e09fe62b0de306` = **state/global v39, fork agent v42** (admitted by exact schema hash/fingerprint).
  - Internal intermediate state-v42 shape reached **inside** the v39 -> current upgrade transaction is handled atomically; an independently opened undeployed state-v42 store without a registered deployed fingerprint or with partial/ambiguous lineage tables is **refused before writes** (mirroring `resolveAgentSchema42Lineage`).
  - **Agent-DB upgrade:** Adds `session_transition_journal` to `openclaw-agent.sqlite` (versioned via the paired agent schema catalog alongside state).
  - **Catalog era & reverse transform (`scripts/lib/sqlite-schema-inputs.mts:66-85,160-184`):** Define `withLegacyContinuationLineage` reverse transform and `state-before-continuation-lineage` full/runtime catalog era, preserving all prior SQL hashes/fingerprints for existing updaters without granting migration admission to unregistered catalog variants.
- **Upgrade backfill (`phase` -> `obligation_state` AND clearing stale `terminal_notice_pending` on Rule-A-scrubbed failed rows, run before boot can dispatch):**
  ```sql
  UPDATE continuation_records
  SET
    obligation_state = CASE
      WHEN phase = 'Held after session reset: payload released' THEN 'held_reset_released'
      WHEN phase = 'Held: interrupted notice refused (requester replaced)' THEN 'held_unproved'
      WHEN terminal_notice_pending IS NOT NULL THEN 'owed'
      ELSE obligation_state
    END,
    terminal_notice_pending = CASE
      WHEN phase = 'Held after session reset: payload released' THEN NULL
      ELSE terminal_notice_pending
    END
  WHERE obligation_state IS NULL;
  ```
- **Automatic route out of a provable legacy hold (exact checked authority, zero TOCTOU):**
  - Pre-lineage rows retain `owner_lineage_id = NULL` at migration.
  - **What `{ state: "bound", epoch }` proves (and does NOT prove):** The deployed credential (`session-recipient-authority.test.ts:60-116,144-175`, `recipient-authority-binding.ts:36-54,64-76`) is a **recipient-key permission credential** (rotates on A->B reassignment/deletion; preserved across first materialization and `/reset`). It proves continuing recipient permission for **that exact recipient session key** — NOT a historical requester identity or an unadmitted delegate's reset generation. NEVER use a return target's credential to stamp a requester's record.
  - **Eligible automatic rebind (zero-TOCTOU conditional state write):** During `runContinuationCustodyBoot` (and before replay), ONLY pre-lineage rows that carry a bound `recipientAuthority` for **that exact recipient key** AND are **not** reset-sensitive debts (excluding **every** reset-sensitive debt: running unadmitted delegate claims, failed still-owed delegate notices, and queued delegate interrupted notices derived from unadmitted claims!) are eligible. Inside **ONE `BEGIN IMMEDIATE` transaction in `openclaw-state.sqlite`**:
    1. Require NO `session_owner_transition_intents` row for `(agent_id, session_key)`.
    2. Require `session_owner_heads` for `(agent_id, session_key)` to have **`head.agent_recipient_epoch === row.recipientAuthority.epoch`** (eliminating the cross-DB TOCTOU where a handover finishes between reading agent DB and writing state DB!).
    3. Write the full proved membership tuple `(head.owner_lineage_id, head.authority_epoch, head.current_session_id, head.current_lifecycle_revision)` onto the row, restore `obligation_state = 'owed'` / clear `deliveryHoldReason = NULL`, and retain the exact same `entryId`. The proved legacy obligation then **automatically resumes and delivers once** (including across restart).
  - **Unprovable or reset-sensitive pre-lineage rows (e.g. v39 Row 2 running claim, wrong-recipient proof, or missing `recipientAuthority`):** Remain visibly held as `obligation_state = 'held_unproved'` / `deliveryHoldReason = 'lineage_unproved'` (non-expiring, payload intact, NEVER dispatched under whoever occupies the session at upgrade). Manual disposition requires explicit operator/owner grant authorization (never comparing against a NULL lineage or opaque UUID alone). Existing payload-less failed receipts are not backfilled into full promises.
- **Required post-approval upgrade verification:**
  - Populated **paired (state + agent)** synthetic **deployed state v39 / fork agent v42 (`f9fcd3a5`) -> current** upgrade + restart test whose input DBs are **produced by running a real `f9fcd3a5` gateway writer** (never hand-shaped JSON!), proving: (1) a **provable pre-lineage recipient-bound obligation** auto-rebinds conditionally on `head.agent_recipient_epoch` and delivers once after restart (with refusal controls for interposed handover, wrong-recipient proof, and reset-sensitive claim), AND (2) a **real `f9fcd3a5`-written Row 2 `running` unadmitted claim with `owner_lineage_id = NULL`** stays held as `held_unproved`, NEVER dispatched under whoever occupies the session at upgrade.
  - Unregistered standalone v42 store refusal control (refused **before either DB is changed**) + internal transform / catalog equivalence tests (`pnpm db:postgres:check` Vitest + generated outputs + `test/scripts/sqlite-schema-catalog-equivalence.test.ts` with pinned predecessor hashes).

---

## 3. Producer Owner-Identity Contract (Creation Through All Paths)

Every obligation binds its owner identity **at creation** (never minted from whoever occupies the key at claim or recovery):

1. **Queued elections (delegate & work creation):** Capture `{ ownerLineageId, sessionId, lifecycleRevision, authorityEpoch, resetGeneration }` at election creation; `claimContinuationSpawnAttempt` / `consumePendingDelegates` (`delegate-store.ts`) **compares** the live head against the election's original grant via `resolveSameOwnerHeadInDatabase` rather than minting a new grant by key.
2. **Record-backed notices:** `deliverOwedDelegateNotice` (`delegate-spawn-interrupted.ts:89`), `work-store.ts` / `work-dispatch-execution.ts` (`retry-exhausted`), and `bracket-election-quarantine.ts:93,260` carry the record's bound `expectedOwnerLineage` into `settleContinuationNotice`.
3. **Post-compaction queue entries (all paths):** `post-compaction-delegate-dispatch.ts:466-489` (both no-`flowId` enqueue and staged release), `delegate-store-post-compaction.ts:251-296`, `delegate-dispatch-recovery.ts:463`, and `enqueueQueueEntryInterruptedNotice` (`post-compaction-delegate-acceptance.ts:29`) carry `expectedOwnerLineage` from creation. Legacy entries lacking lineage metadata are **never silently dropped** — they enqueue with `deliveryHoldReason = 'lineage_unproved'`.
4. **Tree / fanout child returns (`subagent-announce.continuation-return.ts:154-187,245-263` -> `targeting.ts:179-205,280-330`):** Each selected recipient (parent, sibling, grandchild, including silent direct returns) carries its **own** `(recipientSessionKey, recipientOwnerLineageId, recipientOriginOccurrence, recipientAuthorityEpoch)` and deterministic delivery ID — never a single shared `requesterOwnerLineageId` for the whole fanout. Immediate enqueues are fenced by the same `resolveSameOwnerHeadInDatabase` check.

---

## 4. Consumer Resolution Algorithm (`resolveSameOwnerHeadInDatabase`)

All consumers call one shared, pure synchronous SQLite function inside `BEGIN IMMEDIATE` on `openclaw-state.sqlite`:

```ts
type ResolutionScope = "delegate_unadmitted_claim" | "work_notice" | "admitted_return";

type LineageResolution =
  | { kind: "match_current"; head: SessionOwnerHead }
  | { kind: "match_successor"; head: SessionOwnerHead }
  | { kind: "transition_in_flight"; intent: SessionOwnerTransitionIntent }
  | { kind: "revoked_reset"; head: SessionOwnerHead }
  | { kind: "revoked_handover"; head: SessionOwnerHead }
  | { kind: "revoked_deleted" }
  | { kind: "unproved"; reason: "head_missing" | "lineage_missing" | "member_unrecorded" };
```

**Algorithm (O(1) indexed lookup inside `BEGIN IMMEDIATE` — ZERO hop cap):**

1. Check `session_owner_transition_intents` for `(agentId, sessionKey)`. If present -> `{ kind: "transition_in_flight", intent }` (fences all consumers during the cross-DB gap).
2. Load `head` from `session_owner_heads` for `(agentId, sessionKey)`. If absent -> `{ kind: "unproved", reason: "head_missing" }`.
3. If `expected` lacks `ownerLineageId` (pre-migration legacy row):
   - **Fail closed (`{ kind: "unproved", reason: "lineage_missing" }`)** — do NOT accept bare `(sessionId, lifecycleRevision)` equality without independently proved authority, because an actor reassignment can leave both unchanged. Keep payload and a visible non-content hold (`held_unproved`).
4. If `expected.ownerLineageId !== head.owner_lineage_id`:
   - Check latest edge for `expected.ownerLineageId`: if `transition_kind === 'delete'` -> `{ kind: "revoked_deleted" }`; if `transition_kind === 'handover'` -> `{ kind: "revoked_handover", head }`; otherwise -> `{ kind: "unproved", reason: "member_unrecorded" }`.
5. Same `owner_lineage_id` (O(1) lookup via `session_owner_lineage_members` — works identically at hop 1, hop 65, or hop 10,000):
   - Look up `member` in `session_owner_lineage_members` for `(agentId, sessionKey, expected.ownerLineageId, expected.authorityEpoch, expected.sessionId, expected.lifecycleRevision)`.
   - If absent -> `{ kind: "unproved", reason: "member_unrecorded" }`.
   - If `scope === "delegate_unadmitted_claim"` and `(expected.claimResetGeneration ?? member.reset_generation) !== head.reset_generation` -> `{ kind: "revoked_reset", head }` (using the actual **claim** generation so a queued election that legally survived `/reset` and was claimed post-reset is NOT revoked, while Rule A still applies strictly to `delegate_unadmitted_claim` and NEVER to `work_notice` or `admitted_return`!).
   - If `(expected.sessionId, expected.lifecycleRevision, expected.authorityEpoch) === (head.current_session_id, head.current_lifecycle_revision, head.authority_epoch)` -> `{ kind: "match_current", head }`.
   - Otherwise -> `{ kind: "match_successor", head }`.

---

## 5. Atomic Settlement and Pre-Exposure Prompt Adoption (`BEGIN IMMEDIATE`)

### 5.1 Record-Backed Notice Settlement (`settleContinuationNoticeInDatabase`)

Inside **one `BEGIN IMMEDIATE` transaction** in `openclaw-state.sqlite`:
1. Read `continuation_records` by `recordId`; enforce CAS `expectedRevision`, `terminal_notice_pending IS NOT NULL`, **AND `obligation_state NOT IN ('held_reset_released', 'held_unproved', 'held_handover')`** (so held debts never re-enter settlement even if a legacy row carried a stale flag).
2. Call `resolveSameOwnerHeadInDatabase(db, { agentId, sessionKey, expected, scope })` where `scope = record.kind === "delegate" ? "delegate_unadmitted_claim" : "work_notice"`.
3. Branch atomically:
   - **`transition_in_flight`:** Return `{ outcome: "deferred_transition_in_flight" }` without mutating; caller triggers `reconcileTransitionIntents` and retries.
   - **`match_current` or `match_successor`:** Insert into `delivery_queue_entries` (insert-if-absent by deterministic `idempotencyKey`) stamped with `head`'s current `expectedOwnerLineage`; patch `continuation_records`: `terminal_notice_pending = NULL`, **`obligation_state = 'enqueued_for_adoption'`** (NOT `'settled'` — handing custody to the queue is not recipient adoption!), `revision = revision + 1`.
   - **`revoked_reset` (ONLY when `scope === "delegate_unadmitted_claim"`):** Do NOT insert a queue row; patch `continuation_records` (preserving `status ∈ {'running', 'failed'}` so Row 3 covers both!): `phase = 'Held after session reset: payload released'`, `obligation_state = 'held_reset_released'`, `state_json = scrubResetClaimStateJson(state_json)`, `attachment_id = NULL`, `terminal_notice_pending = NULL`, `revision = revision + 1`, plus convergent `continuation_payload_transfers` row if co-holders exist (§6.7).
   - **`revoked_handover`:** Do NOT insert a queue row; keep `terminal_notice_pending` and payload intact; set `obligation_state = 'held_handover'`, `phase = 'Held: authority handed over'`.
   - **`unproved`:** Do NOT insert a queue row; keep `terminal_notice_pending` and payload intact; set `obligation_state = 'held_unproved'`, `phase = 'Held: owner lineage unproved'`.
   - **`revoked_deleted`:** Set `status = 'cancelled'`, `terminal_notice_pending = NULL`, `obligation_state = 'refused'`, scrub attachment.

### 5.2 Single-Agent-DB Consumption Decision, State-DB Settlement, and Send-State Contract

**Core architectural simplification (eliminating the cross-DB adoption handoff):** Do **not** split the consumption decision across `openclaw-state.sqlite` and `openclaw-agent.sqlite`, and do **not** rely on an in-process coordinator mutex. Instead:
- **`openclaw-agent.sqlite`** (where `transcript_events`, `session_nodes`, `session_recipient_authority`, `session_transition_journal`, `agent_delivery_leases`, and `agent_delivery_adoptions` all live) is the **SOLE authority** for the adoption decision, committed inside **ONE `BEGIN IMMEDIATE` transaction**. SQLite's single-writer lock on `openclaw-agent.sqlite` provides **cross-process exclusion** with zero in-process coordinator and zero lock-inversion risk against existing agent-DB writers (`assignSessionOwner`, `preparedLifecycle.withCommit`, `readUnderAdmission`).
- **`openclaw-state.sqlite`** keeps only the obligation (`continuation_records`, `delivery_queue_entries`) and its lineage; `delivery_queue_entries.status = 'completed'` is strictly a **projection** of `agent_delivery_adoptions` (nothing else moves it to adopted/completed, and a crash between the agent commit and the state projection is 100% reconcilable from `agent_delivery_adoptions` alone).
- **Cross-agent boundary (explicit):** Every `delivery_queue_entries` row targets ONE explicit `(agent_id, session_key)` whose transcript lives in that receiving agent's single `openclaw-agent.sqlite`. Cross-agent flows (e.g. `agent-A` spawning or receiving returns from `agent-B`) each use their own recipient-scoped queue row addressed to the receiving agent's DB, so adoption never spans two agent DBs; any malformed/legacy attempt to redirect adoption across two different agents' DBs in one transaction is **refused and stays `held_unproved`**.

1. **Replay wake (`deliverPendingSessionDelivery` in `server-restart-sentinel-delivery.ts` + `continuation-wake.ts:237`):**
   - Calls `prepareDeliveryReplayInDatabase(db, { entryId })` inside `BEGIN IMMEDIATE` in `openclaw-state.sqlite` (and checks `agent_delivery_adoptions` first: if a receipt already exists, reconciles `delivery_queue_entries.status = 'completed'` without re-waking!):
     - `transition_in_flight` -> `deliveryHoldReason = 'transition_in_flight'`, returns `deferred_held` (triggers `reconcileTransitionIntents`).
     - `unproved` -> `deliveryHoldReason = 'lineage_unproved'` (keeps `status = 'pending'` & payload; **never** dead-letters to `failed_receipt`).
     - `revoked_handover` -> `deliveryHoldReason = 'handover_held'` (keeps `status = 'pending'` & payload for original owner).
     - `revoked_reset` (unadmitted delegate notice only) -> scrubs notice body to non-content reset-released receipt.
     - `revoked_deleted` -> dead-letters cleanly (`session deleted`).
     - `match_current` / `match_successor` -> clears `deliveryHoldReason` and enqueues a **wake handle (`{ entryId, rootEntryId, sourceRecordId, originSummaryJson, expectedOwnerLineage, recoveryPrincipalId, expectedAgentHead: { sessionId, lifecycleRevision, agentRecipientEpoch } }`)** carrying the obligation's immutable provenance directly from creation (never derived from the current occupant!) — NOT an unfenced raw payload — into the continuing head's turn queue.
2. **Agent-DB Lease Acquisition & Takeover (`acquireAgentDeliveryLeaseInDatabase`, in `openclaw-agent.sqlite` `BEGIN IMMEDIATE`):**
   - Before reading payload bytes for a turn `turnRunId`, the turn acquires or takes over `agent_delivery_leases(entry_id)` **as a WRITE in `openclaw-agent.sqlite`**:
     - If `agent_delivery_adoptions(entry_id)` already exists -> **reconcile existing adoption row** (never insert a second row!) and return `{ outcome: "already_adopted" }`.
     - If no active lease exists -> `INSERT` (`fencing_generation = 1`).
     - If an expired lease exists -> `UPDATE agent_delivery_leases SET turn_run_id = ?, fencing_generation = fencing_generation + 1, leased_until = ? WHERE entry_id = ? AND leased_until <= ?` (bump `fencing_generation` durably in `openclaw-agent.sqlite`!).
3. **THE ONE Atomic Consumption Transaction (`commitDeliveryAdoptionInAgentDatabase`, ONE `BEGIN IMMEDIATE` in `openclaw-agent.sqlite`):**
   - **FIRST statement after `BEGIN IMMEDIATE` (no deferred read-then-write retried on stale reads after `SQLITE_BUSY`!):**
     1. **Lease & fencing-token CAS:** `DELETE FROM agent_delivery_leases WHERE entry_id = ? AND turn_run_id = ? AND fencing_generation = ?`. If `changes !== 1` (stale generation / taken over by another process!) -> **ROLLBACK & REFUSE — 0 bytes persisted!**
     2. **Cross-process transition fence:** Verify `NOT EXISTS (SELECT 1 FROM session_transition_journal WHERE agent_id = ? AND session_key = ? AND status = 'pending')` AND no `status = 'committed'` superseded `expectedAgentHead`. If a revoking writer started Phase 1 or committed Phase 2 -> **ROLLBACK & REFUSE — 0 bytes persisted!**
     3. **Authoritative head & recipient-epoch check (in `openclaw-agent.sqlite`):** Verify `session_nodes.(current_session_id, lifecycle_revision) === expectedAgentHead.(sessionId, lifecycleRevision)` AND `session_recipient_authority.epoch === expectedAgentHead.agentRecipientEpoch`. If mismatch -> **ROLLBACK & REFUSE — 0 bytes persisted!**
     4. **Stage user turn privately into `agent_staged_delivery_inputs`** (carrying `entry_id`, `turn_run_id`, `owner_lineage_id`, and the full runnable prompt payload — **NOT yet visible in ordinary `transcript_events`**, so a concurrent handover or `/reset` before send can never expose unsent old-owner bytes to a replacement reader, archive, or successor prompt!).
     5. **Insert canonical receipt (`UNIQUE(entry_id)` PRIMARY KEY, preserving `root_entry_id` [equals `entry_id` for originals; inherited parent `root_entry_id` for replacements], freezing `source_record_id`, `origin_summary_json`, immutable `adopted_turn_run_id` alongside initial `execution_turn_run_id` + `execution_turn_generation = 1` + `execution_boot_epoch = current_boot_epoch`, `adoption_fencing_generation` [IMMUTABLE], `owner_lineage_id`, `recovery_principal_id` [from `admitted-run-operator-authority.types.ts:15-49` for the addressed recipient], integer `authority_epoch`, and immutable `adopted_*` columns alongside initial `dispatch_target_*` columns):** `INSERT INTO agent_delivery_adoptions(entry_id, root_entry_id, source_record_id, origin_summary_json, adopted_turn_run_id, execution_turn_run_id, execution_turn_generation, execution_boot_epoch, adoption_fencing_generation, dispatch_attempt_seq, agent_id, session_key, owner_lineage_id, recovery_principal_id, authority_epoch, adopted_session_id, adopted_lifecycle_revision, adopted_recipient_epoch, dispatch_target_session_id, dispatch_target_lifecycle_revision, dispatch_target_recipient_epoch, transcript_event_seq, dispatch_state, adopted_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'not_sent', ?, ?)`. If `entry_id` already exists -> `SQLITE_CONSTRAINT_PRIMARYKEY` rolls back atomically (**one canonical adoption per delivery identity, ever!**).
     - **Batched wakes (`continuation-wake.ts:181-207`, `managed-delivery-turn-lifecycle.ts:99-115`):** Entries batched into a single turn MUST share the same `recovery_principal_id` (same-principal batching invariant; entries with different recovery principals run in separate turns!). ALL `k` entries commit their lease CAS + per-entry `agent_staged_delivery_inputs` member contribution + `agent_delivery_adoptions` rows atomically in **this ONE `openclaw-agent.sqlite` `BEGIN IMMEDIATE` transaction** under one shared non-null **`adopted_turn_run_id = execution_turn_run_id`** while retaining **per-entry `UNIQUE(entry_id)` identity and per-entry disposition** (a fenced entry never deletes or masks an unrelated entry!).
     6. **COMMIT.**
4. **Disposition-Aware Idempotent State-DB Projection (`settleAdoptedDeliveryInStateDatabase`):**
   - After `commitDeliveryAdoptionInAgentDatabase` commits (and idempotently on restart/sweep from `agent_delivery_adoptions` + `agent_interrupted_obligations` alone), `openclaw-state.sqlite` projects the **immutable adopted-at identity** `(owner_lineage_id, authority_epoch, adopted_session_id, adopted_lifecycle_revision, adopted_turn_run_id)` into `delivery_adoption_receipts` (NEVER reading from `execution_turn_run_id`, `dispatch_target_*`, or a later `session_owner_heads`!) and projects `delivery_queue_entries` + `continuation_records.obligation_state` **accounting for explicit owner dispositions**:
     - `sent_completed` / `sent_failed` / `released_to_owner` / `resolved_by_owner` / `cancelled_by_owner` (or `agent_interrupted_obligations.disposition IN ('resolved_by_owner', 'cancelled_by_owner')`) -> `delivery_queue_entries.status = 'completed'`, `continuation_records.obligation_state = 'settled'` (never reintroducing a resolved/cancelled obligation!).
     - `not_sent` / `uncertain` -> `delivery_queue_entries.status = 'completed'` (tombstoning the queue row so no second adoption can occur), `continuation_records.obligation_state = 'enqueued_for_adoption'` (until terminal).
     - `interrupted_open` (with `disposition IN ('open_interrupted', 're_elected_new_entry')`) -> `delivery_queue_entries.status = 'completed'`, `continuation_records.obligation_state = 'interrupted_open'` (repeatable across either cross-store commit; keeps unresolved evidence visible without resurrecting a resolved source!).
     - `held_handover_unsent` -> `delivery_queue_entries.status = 'completed'`, `continuation_records.obligation_state = 'held_handover'` (recoverable old-owner custody in `agent_staged_delivery_inputs`, listed in `/continuations` until released/cancelled!).
     - `fenced_reset_rule_a` -> `delivery_queue_entries.status = 'completed'`, `continuation_records.obligation_state = 'held_reset_released'` (Rule A non-content custody!).
     - `fenced_session_deleted` -> `delivery_queue_entries.status = 'completed'`, `continuation_records.obligation_state = 'refused'` (session deleted; distinct from Rule A!).
5. **External Dispatch Outside Txn, Operation-Level Write-Ahead Ledger (`agent_turn_effect_inventory` + `agent_effect_operations`), and the Scoped GATES Recovery Contract:**
   - External provider HTTP dispatch ALWAYS runs **outside** the SQLite write transaction, owned **per turn** by the non-null canonical key **`turn_run_id`**.
   - **Pre-send promotion & dispatch CAS (in `openclaw-agent.sqlite` `BEGIN IMMEDIATE`, immediately BEFORE initiating provider HTTP send):**
     - Re-verify `session_nodes`, `session_recipient_authority`, `NOT EXISTS session_transition_journal(status = 'pending')`, and `NOT EXISTS agent_fenced_turns(turn_run_id = ?)`:
       - If a `pending` transition is in flight: **defer** (do NOT discard a valid staged input before the transition resolves!).
       - If Phase 2 already committed a handover/reset/delete for all entries in `turn_run_id`: the transition owner ALREADY updated `dispatch_state`, so the CAS below matches `0` rows and aborts cleanly with **0 bytes promoted or sent**.
       - If head & authority match: assemble the promoted prompt strictly from the **surviving `dispatch_state = 'not_sent'` member contributions** of `execution_turn_run_id` in `agent_staged_delivery_inputs`, insert into readable `transcript_events` (tagged with `owner_lineage_id`), delete those promoted staging rows, insert `agent_turn_effect_inventory(turn_run_id, next_invocation_seq, has_ended_unknown, sealed, expected_op_count, updated_at) VALUES (?, 1, 0, 0, 0, ?)`, and CAS `UPDATE agent_delivery_adoptions SET transcript_event_seq = ?, dispatch_state = 'uncertain', dispatch_attempt_seq = dispatch_attempt_seq + 1, updated_at = ? WHERE execution_turn_run_id = ? AND dispatch_state = 'not_sent'` (leaving `adopted_turn_run_id` and `adoption_fencing_generation` IMMUTABLE!). **This CAS is the explicit boundary after which the request is potentially in flight.**
   - **Operation-Level Write-Ahead Ledger Rules (ENFORCED at EVERY real issue boundary — bypasses refuse!):**
     1. **Runner-assigned `(turn_run_id, seq)` invocation keys + Enforced "No Resume" on restart (never taken from model/provider IDs!):**
        - **Allocation:** Inside `openclaw-agent.sqlite` `BEGIN IMMEDIATE`, the turn runner allocates the next monotonic `seq` from `agent_turn_effect_inventory.next_invocation_seq` (`invocation_key = ${turn_run_id}:${seq}`) and commits BEFORE first issue. Two distinct model responses that both emit `call_1` receive distinct runner keys (`t1:1`, `t1:2`) — zero collision!
        - **In-process retry:** Reuses the runner's already-assigned `(turn_run_id, seq)` and looks up `SELECT op_id, effect_outcome FROM agent_effect_operations WHERE invocation_key = ?`: if `'confirmed_succeeded'` -> return/reconcile outcome (0 second issue); if `'registered_unknown'` -> **REFUSE / HOLD** (never re-issue!).
        - **Mid-turn unknown terminates further side effects (🍃 + 🌫 + DZ12 — W8, W8 race, W8c & W8d):** When ANY side-effecting op times out mid-turn, **ONE single `openclaw-agent.sqlite` `BEGIN IMMEDIATE` transaction** executes the **CAS** `UPDATE agent_effect_operations SET in_flight_active = 0, updated_at = ? WHERE op_id = ? AND in_flight_active = 1 AND effect_outcome = 'registered_unknown'` — **ONLY IF `changes() === 1`** does it execute `UPDATE agent_turn_effect_inventory SET has_ended_unknown = 1, updated_at = ? WHERE turn_run_id = ?` and transition the turn to `interrupted_open`! If `changes() === 0` (because a late outcome `confirmed_succeeded` or `confirmed_failed` already landed and set `in_flight_active = 0` — **W8d**!), the timeout writer rolls back / no-ops so the late outcome is **PRESERVED** and `has_ended_unknown` stays `0`! When `changes() === 1`, zero race window exists for a concurrent next call to slip in before the barrier: any **further** side effect (including a model-driven retry re-emitting the same call under a new `seq`) is **REFUSED atomically**, while **parallel sibling ops already claimed before the barrier remain visible (`in_flight_active = 1`, `effect_outcome = 'registered_unknown'`, NOT relabelled unsent, and `sealed` remains `0` — never sealed early!)**. (By contrast, an *actively executing* outer tool with `in_flight_active = 1` does NOT set `has_ended_unknown = 1`, so its own distinct nested child launch is admitted cleanly!)
        - **Classified "No Resume" vs Safe Carry on restart (🌫 + 🌻 — paired W9a & W9b + terminal-first guard + `execution_boot_epoch < current_boot_epoch` boundary):** On Gateway startup/restart, the Gateway mints a strictly increasing durable `current_boot_epoch`, and `runContinuationCustodyBoot(current_boot_epoch)` selects **ONLY pre-restart rows where `execution_boot_epoch < current_boot_epoch`** per `old_execution_turn_run_id` inside `openclaw-agent.sqlite` `BEGIN IMMEDIATE` BEFORE any queued callback or redelivery can run (so a second worker scanning AFTER the first committed `T0 -> T1` in the **same** boot sees `T1.execution_boot_epoch = current_boot_epoch` and excludes fresh `T1`, while a real next restart with `current_boot_epoch + 1` includes `T1`!):
          - **FIRST BRANCH PER ENTRY — Terminal or owner-disposed (`dispatch_state IN ('sent_completed', 'sent_failed', 'released_to_owner', 'resolved_by_owner', 'cancelled_by_owner', 'fenced_reset_rule_a', 'fenced_session_deleted')`):** **Strict no-op — NEVER reopened, NEVER transferred, NEVER interrupted**, even if a sibling in the same mixed turn is `uncertain` or `not_sent`!
          - **Possibly-dispatched (`dispatch_state = 'uncertain'` or any row in `agent_turn_effect_inventory` / `agent_effect_operations` — W9a):** Immediately insert `old_execution_turn_run_id` into `agent_fenced_turns(fenced_reason = 'restart_no_resume')` (so EVERY queued callback/redelivery is refused at admission across all routes: tools, native+ACP child launches at `dispatchSubagentGateway`, live/recovered channel sends at `deliver-channel.ts`/`delivery-queue-recovery.ts`/`send.outbound.ts`, and async transcript appends at `session-manager-append.ts:630-657`), **THEN reconcile each remaining non-terminal member by reusing the canonical two-level terminal-aware settlement rule below (Step 5 + Recovery Contract — NEVER a second variant!)**: inventory presence alone is NOT an unresolved obligation, AND `sealed = 1` without durable `__openclaw.runTerminal === true` is NOT terminal proof! Only when `__openclaw.runTerminal === true` AND `agent_turn_effect_inventory.sealed = 1` AND `COUNT(DISTINCT op_id) = expected_op_count`: finalize a member to `sent_completed` if all its mapped ops have `effect_outcome IN ('not_required', 'confirmed_succeeded')` (including silent `'not_required'` members), or to `sent_failed` on terminal error with zero `'registered_unknown'` mapped ops (proved `'confirmed_failed'`); otherwise (missing `runTerminal`, unsealed inventory, missing expected ops, or any `'registered_unknown'` mapped op) transition that member to `interrupted_open`!
          - **Positively never-dispatched (`dispatch_state = 'not_sent'`, staged privately in `agent_staged_delivery_inputs`, ZERO rows in `agent_turn_effect_inventory` / `agent_effect_operations` — W9b):** Inside **ONE `openclaw-agent.sqlite` `BEGIN IMMEDIATE` transaction**, insert dead `old_execution_turn_run_id` into `agent_fenced_turns(fenced_reason = 'restart_handed_to_fresh_executor')`, **CAS-transfer** surviving `not_sent` entries (including surviving members of mixed-member turns where another member was cancelled/reset!) via `UPDATE agent_delivery_adoptions SET execution_turn_run_id = ?, execution_turn_generation = execution_turn_generation + 1, execution_boot_epoch = ?, updated_at = ? WHERE entry_id = ? AND dispatch_state = 'not_sent' AND execution_turn_run_id = ? AND execution_turn_generation = ? AND execution_boot_epoch < ?` (requiring `changes === 1` so two racing boot workers — whether concurrent OR sequential in the same boot — transfer to **exact ONE** fresh executor without touching immutable `adopted_turn_run_id`!), and update `agent_staged_delivery_inputs.turn_run_id = new_execution_turn_run_id` so the provable never-dispatched promise carries and delivers **once** without stranding! Unclassified tools fail closed (only an explicit read-only allowlist skips the ledger); non-transcript `adoptedWithoutReceipt` creates `agent_turn_effect_inventory` first; adapters unable to provide per-segment registration are refused before handoff!
     2. **Runner-owned per-action complete contributor set — trustworthy at CONSTRUCTION (never caller-supplied subsets — 🌫 + 🩸 + 🌊 — W10):**
        - At adoption, `agent_delivery_adoptions` freezes the turn's complete adopted member set `M(turn_run_id)`.
        - **Construction-time invariant:** Any shared turn defaults to **`C = M(turn_run_id)`** (the whole adopted member set) — no caller or helper may omit `A` at construction or strip cancelled `A` from a shared payload! A genuinely `{B}`-only action is constructed **ONLY** from an **independently attributable runner-owned subturn/context that excludes `A` from the start** (and that immutable contributor set is carried through nested child launches!).
        - Inside the claim `BEGIN IMMEDIATE` transaction, the runner verifies `C` is non-empty, `C ⊆ M(turn_run_id)`, matches the context's frozen contributor set (any claim omitting a member of its construction context -> **REFUSED**, W10!), AND `NOT EXISTS (SELECT 1 FROM agent_delivery_adoptions WHERE entry_id IN (C) AND dispatch_state IN ('cancelled_by_owner', 'fenced_reset_rule_a', 'fenced_session_deleted'))`. Thus cancelling `A` refuses paused shared `{A, B}` work while a separately assembled isolated `{B}`-only context (and its nested child launches) proceeds!
     3. **Atomic fence check + write-ahead claim BEFORE invocation in its OWN `BEGIN IMMEDIATE` transaction (RELEASE RULE + Immutable `agent_pending_blocked_actions` + `agent_effect_risk_decisions`!):** Before issuing ANY side-effecting operation, the execution owner executes ONE `openclaw-agent.sqlite` `BEGIN IMMEDIATE` transaction that:
        - Checks `NOT EXISTS (SELECT 1 FROM agent_fenced_turns WHERE turn_run_id = ?)` AND `agent_turn_effect_inventory.sealed = 0` AND `agent_turn_effect_inventory.has_ended_unknown = 0` AND the complete contributor-set cancel check above.
        - **RELEASE RULE (immutable `effect_outcome` + one-shot grant bound to immutable `(for_pending_action_id, for_payload_digest_sha256)`, scoped to INHERITED prior-turn ops via `o.turn_run_id != current_turn_run_id`!):**
          ```sql
          SELECT 1
          FROM agent_effect_operations o
          JOIN agent_effect_operation_entries e ON e.op_id = o.op_id
          WHERE e.root_entry_id IN (<affected_root_entry_ids>)
            AND o.turn_run_id != ?
            AND o.effect_outcome = 'registered_unknown'
            AND NOT EXISTS (
              SELECT 1
              FROM agent_effect_risk_decisions d
              WHERE d.op_id = o.op_id
                AND d.decision = 'accepted_risk'
                AND d.consumed_by_op_id IS NULL
                AND d.revoked_by_decision_id IS NULL
                AND d.for_pending_action_id = ?
                AND d.for_payload_digest_sha256 = ?
            )
          ```
          - **When blocked (no matching unconsumed, unrevoked grant for every inherited unknown):** The runner inserts the blocked action into **`agent_pending_blocked_actions`** (freezing `pending_action_id`, route, `conflict_scope_key`, `affected_entries_json`, `private_payload_json`, and `payload_digest_sha256` — completely distinct from `agent_effect_operations`!) and surfaces it in `/continuations` for explicit owner decision. Any different write `Y` on the same target or changed payload bytes produces a different `(pending_action_id, payload_digest_sha256)` and is **BLOCKED**!
          - **Blocked-action re-entry (exact `pending_action_id` reload + `UNIQUE(pending_action_id)` one-claim binding — W11 & W11b!):** After `/continuations dispose-op <op_id> accept-risk --for-action <pending_action_id>` commits (OR even if all inherited unknowns reconciled before first re-entry!), the runner **reloads the frozen row directly from `agent_pending_blocked_actions WHERE pending_action_id = ?`** (preserving the exact `pending_action_id`, `payload_digest_sha256`, `affected_entries_json`, and `private_payload_json`), recomputes and asserts SHA-256 equality with `payload_digest_sha256`, and enters this `BEGIN IMMEDIATE` transaction: **FIRST** it checks `SELECT op_id, effect_outcome FROM agent_effect_operations WHERE pending_action_id = ?` — if a claim ALREADY exists for `pending_action_id`, it returns/reconciles that existing `op_id` and its `effect_outcome` immediately (NEVER allocating a new `(turn_run_id, seq)` and NEVER issuing a second time!).
          - **When ALL inherited unknown ops have matching unconsumed, unrevoked `accepted_risk` grants for THIS exact `(pending_action_id, payload_digest_sha256)` (or zero inherited unknowns remain):** This SAME `BEGIN IMMEDIATE` transaction allocates `(turn_run_id, seq)`, inserts `agent_effect_operations(op_id, invocation_key, pending_action_id, turn_run_id, effect_kind, conflict_scope_key, payload_digest_sha256, egress_idempotency_key, in_flight_active, effect_outcome, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'registered_unknown', ?, ?)` (where `pending_action_id` is `UNIQUE`, making a second claim for the same approved proposal physically impossible!), inserts `agent_effect_operation_entries(op_id, root_entry_id, entry_id)` for every member in `C`, AND **atomically consumes ALL matching decisions** (`UPDATE agent_effect_risk_decisions SET consumed_by_op_id = ? WHERE decision_id = ? AND consumed_by_op_id IS NULL AND revoked_by_decision_id IS NULL`, asserting `changes === 1` for EVERY required decision or rolling back!). The inverse relation (`SELECT decision_id FROM agent_effect_risk_decisions WHERE consumed_by_op_id = ?`) is the **single authoritative consume-all receipt**, leaving every prior row's `effect_outcome = 'registered_unknown'` and decision principal/timestamp **IMMUTABLE**!
        - Commits BEFORE invoking the tool, child spawn, or channel send.
     4. **Honest outcome & quiescence boundary:** After a crash, any `effect_outcome = 'registered_unknown'` row is **POSSIBLY ISSUED** (never presumed unsent!). Local timeout/error ≠ `confirmed_failed` (only proven downstream failure sets `confirmed_failed`). Late results from an already-admitted old operation update that original `op_id`'s `effect_outcome` independently without overwriting any row in `agent_effect_risk_decisions`.
     5. **Explicit inventory sealing owner & two-level completion proof (required for BOTH `sent_completed` and `sent_failed`):** The turn finalizer seals `agent_turn_effect_inventory(sealed = 1, expected_op_count = <registered_op_count>)` inside `openclaw-agent.sqlite` `BEGIN IMMEDIATE` ONLY after all tool, child, and outbound producers for `turn_run_id` have finished admitting work. Silent members register an explicit `effect_outcome = 'not_required'` row per silent member. Settlement uses **two-level counting**: (Level 1 — turn completeness) `agent_turn_effect_inventory.sealed = 1` AND `COUNT(DISTINCT op_id)` in `agent_effect_operations WHERE turn_run_id = ?` equals `expected_op_count`; (Level 2 — per-member mapped outcomes) for each member `entry_id`, every `op_id` mapped to `entry_id` in `agent_effect_operation_entries` is proved (`IN ('not_required', 'confirmed_succeeded')` for `sent_completed`, or zero `registered_unknown` for `sent_failed`). Any member with an unsealed turn inventory or any `registered_unknown` mapped op stays **`interrupted_open`**! Promised-no-duplicate continuation deliveries are excluded from `delivery-queue-recovery-policy.ts:37-67`'s blind retry fallback.
   - **Scoped GATES Recovery Contract (boot & recovery scan `agent_delivery_adoptions WHERE dispatch_state IN ('not_sent', 'uncertain')`, reconstructible WITHOUT state-DB projection!):**
     - **Carry eligibility:** **`not_sent`** is **positive proof of never dispatched** for the staged turn (eligible for automatic same-owner compaction/restart carry on the verified `dispatch_target_*` head). **`sent_completed`** is terminal (never re-sent). **`uncertain` / `interrupted_open`** are NEVER auto-carried!
     - **`dispatch_state = 'uncertain'` (possibly dispatched — NO automatic resume/resend/re-post in this release!):**
       - Per-entry calculation: for a batched turn where `__openclaw.runTerminal === true` and `sealed = 1`, settle ONLY members whose ops are all in `('not_required', 'confirmed_succeeded')`; open `agent_interrupted_obligations` ONLY for affected members with unproven progress, `registered_unknown` ops, or unsealed inventory (never reopening an already-proved, scrubbed, or owner-disposed member!).
       - In EVERY unproven case (crash after pre-send CAS / before socket write, missing reply, intermediate `tool_use`, `tool_use` persisted -> effect commits -> crash before result, terminal error + unknown effect, or unsealed/unknown egress): atomically set `dispatch_state = 'interrupted_open'`, insert `agent_interrupted_obligations` + `>= 1` rows in `agent_interrupted_obligation_dimensions` (non-emptiness enforced by the transactional writer; vocabulary enforced by SQLite `CHECK`), discoverable directly in `/continuations` even if notification fails!
       - **Non-transcript (`adoptedWithoutReceipt`) paths (ONE canonical claim owner — W11c!):** MUST enter the **same Step 3 canonical claim owner** (NEVER a separate hard-coded `NULL` bypass!). Inside `BEGIN IMMEDIATE`, **FIRST** run Step 3's `pending_action_id` lookup (if an existing claim already exists, return it immediately without touching inventory!), ensure the parent inventory exists WITHOUT resetting `next_invocation_seq`/`has_ended_unknown`/`sealed` via `INSERT OR IGNORE INTO agent_turn_effect_inventory(turn_run_id, next_invocation_seq, has_ended_unknown, sealed, expected_op_count, updated_at) VALUES (?, 1, 0, 0, 0, ?)`, run Step 3's fence/release-rule gate + atomic consume-all, then write `INSERT INTO agent_effect_operations(op_id, invocation_key, pending_action_id, turn_run_id, effect_kind, conflict_scope_key, payload_digest_sha256, egress_idempotency_key, in_flight_active, effect_outcome, created_at, updated_at) VALUES (?, ?, ?, ?, 'channel_egress', ?, ?, ?, 1, 'registered_unknown', ?, ?)` (binding `?` to the reloaded `pending_action_id` on approved re-entry or `NULL` only on a fresh non-pending claim!) + `INSERT INTO agent_effect_operation_entries(op_id, root_entry_id, entry_id) VALUES (?, ?, ?)` + `agent_delivery_adoptions(dispatch_state = 'uncertain')` BEFORE sending; crash before ack records `interrupted_open` (`dimension = 'egress'`).
6. **Authorized-Owner Inspection and Disposition Path (`/continuations`, Authenticated Historical Principal + Per-Operation Disposal + Batched Entries + `held_handover_unsent`):**
   - **Single canonical principal-authorization rule (used identically across ALL `/continuations` commands):** Authorization checks the caller's authenticated principal against the record's bound **`recovery_principal_id`** (captured from `admitted-run-operator-authority.types.ts:15-49` for the addressed recipient; if `NULL`/unprovable, **admin-only** or held — NEVER equating knowing an `entry_id`, today's `senderIsOwner`, an opaque `owner_lineage_id`, or a recipient epoch with that grant!), with explicit `operator.admin` scoped fallback. An authorized owner can address their old `entry_id` from any authorized session context even after B occupies A's session key.
   - `/continuations list` (and `/continuations inspect <entry_id>`): Queries `openclaw-agent.sqlite` directly for:
     - `agent_interrupted_obligations WHERE disposition = 'open_interrupted'` **OR** (`disposition = 're_elected_new_entry'` AND (`EXISTS (SELECT 1 FROM agent_effect_operations o JOIN agent_effect_operation_entries e ON e.op_id = o.op_id WHERE e.root_entry_id = ? AND o.effect_outcome = 'registered_unknown')` OR `EXISTS (SELECT 1 FROM agent_interrupted_obligation_dimensions d WHERE d.entry_id = ?)`)) — showing bidirectional `entry_id <-> replacement_entry_id` and every `registered_unknown` operation!
     - `agent_delivery_adoptions WHERE dispatch_state = 'held_handover_unsent'` (private staging), AND held state-DB records/queue rows (non-content to unauthorized occupants).
   - `/continuations re-elect <entry_id>` (authorized per single principal rule — **crash-safe 3-branch CAS**):
     1. **Step 1 (`openclaw-agent.sqlite` `BEGIN IMMEDIATE`):**
        - **Branch A (`disposition = 'open_interrupted'` -> success):** `INSERT OR IGNORE INTO agent_fenced_turns(turn_run_id, ...)` (tolerating an already-fenced turn from a sibling!), derive deterministic `replacement_entry_id = reelect:${entry_id}`, and CAS `UPDATE agent_interrupted_obligations SET disposition = 're_elected_new_entry', replacement_entry_id = ? WHERE entry_id = ? AND disposition = 'open_interrupted'` (`changes === 1`) — keeping old `entry_id` closed with its `agent_effect_operations` ledger attached and leaving sibling batched rows `'open_interrupted'` -> proceed to Step 2.
        - **Branch B (`disposition = 're_elected_new_entry'` -> same-election retry):** Idempotently proceed to Step 2 with the **existing** `replacement_entry_id`.
        - **Branch C (`disposition IN ('resolved_by_owner', 'cancelled_by_owner')` -> already-resolved refusal):** **Refuse cleanly — NO fence, NO replacement entry created!**
     2. **Step 2 (`openclaw-state.sqlite` `BEGIN IMMEDIATE`, idempotent by `replacement_entry_id`):** `INSERT OR IGNORE` the new provenance-linked entry (`id = replacement_entry_id`, `root_entry_id = parent.root_entry_id`, `parent_interrupted_entry_id = entry_id`) into `delivery_queue_entries`. Because the replacement inherits `root_entry_id`, **ANY inherited `effect_outcome = 'registered_unknown'` row mapped to `root_entry_id` in `agent_effect_operation_entries` blocks replacement side effects at effect admission** (read-only allowlisted inspection/reconciliation stays open) until reconciled with downstream evidence or authorized by a one-shot bounded `accept-risk`!
   - `/continuations dispose-op <op_id> accept-risk --for-action <pending_action_id> | abandon` (authorized per single principal rule): Looks up the frozen `payload_digest_sha256` from `agent_pending_blocked_actions(pending_action_id)` and appends an **immutable `agent_effect_risk_decisions` row** (`decision_id`, `op_id`, `decision`, `decided_by_principal_id`, `for_pending_action_id`, `for_payload_digest_sha256`, `consumed_by_op_id = NULL`, `revoked_by_decision_id = NULL`, `created_at`) while **leaving `agent_effect_operations.effect_outcome = 'registered_unknown'` IMMUTABLE**! On **`abandon`**, inside the same `BEGIN IMMEDIATE` transaction, also executes `UPDATE agent_effect_risk_decisions SET revoked_by_decision_id = ? WHERE op_id = ? AND decision = 'accepted_risk' AND consumed_by_op_id IS NULL AND revoked_by_decision_id IS NULL` — so an `abandon` before admission immediately revokes any unconsumed `accept-risk` grant (admission refuses!), while an already-consumed grant keeps its immutable receipt untouched! `/continuations inspect` displays `effect_outcome`, every immutable decision row, pending blocked actions, and any linked replacement `op_id` after restart.
   - `/continuations release <entry_id>` / `cancel <entry_id>` (for `held_handover_unsent`, authorized per single principal rule): Releases/cancels staged payload to the authenticated original owner, deletes the private staging row, and updates `agent_delivery_adoptions.dispatch_state = 'released_to_owner' | 'cancelled_by_owner'` (terminal exit so projection & listing stop showing it as held!).
   - `/continuations resolve <entry_id>` (for `interrupted_open`, authorized per single principal rule): Owner acknowledges and closes the open obligation (`agent_interrupted_obligations.disposition = 'resolved_by_owner'`, `agent_delivery_adoptions.dispatch_state = 'resolved_by_owner'`) with an audit receipt (distinct from cancellation; never converts unknown effects into confirmed success/non-send).
   - `/continuations cancel <entry_id>` (for `interrupted_open` or live adopted work, authorized per single principal rule): Explicitly stops future work for `<entry_id>` (`agent_interrupted_obligations.disposition = 'cancelled_by_owner'`, `agent_delivery_adoptions.dispatch_state = 'cancelled_by_owner'`) AND inserts `turn_run_id` into **`agent_fenced_turns`** whenever no uncancelled sibling entries remain in `turn_run_id` (for a partial batch cancel, the admission gate's per-entry `dispatch_state = 'cancelled_by_owner'` check blocks any new write attributing `<entry_id>` while leaving surviving uncancelled siblings runnable!).

**Complete Schedule Walkthrough (All 🩸 / 🌊 / DZ4 Schedules):**

| Schedule | Outcome under Single-Agent-DB Consumption Protocol |
|---|---|
| `prepare(T)` -> cross-process Phase 1 (`/reset` or handover) -> `T` attempts consumption | Phase 1 wrote `session_transition_journal(status = 'pending')` in `openclaw-agent.sqlite`; `commitDeliveryAdoptionInAgentDatabase` checks `status = 'pending'` inside its ONE `BEGIN IMMEDIATE` and **refuses (0 stale bytes persisted, 0 send)**. |
| Slow-but-LIVE adopter `T` pauses -> `U` adopts `entryId` -> `T` resumes under unchanged head | `U` committed `agent_delivery_adoptions(entry_id PRIMARY KEY)` in `openclaw-agent.sqlite`; `T`'s `INSERT` fails atomically with `SQLITE_CONSTRAINT_PRIMARYKEY` -> **0 duplicate user turn, 0 duplicate adoption**. |
| `T` commits adoption (`not_sent`) -> cross-process Phase 1 (`pending`) -> `T` reaches pre-send | While `session_transition_journal.status = 'pending'`, pre-send **DEFERS** to the transition owner (never discards a valid promise!). Once Phase 2 commits, the transition owner applies the exact disposition: compaction rebinds `entry_id` -> automatic staged delivery on continuing head; `/reset` Rule A deletes staged payload -> `fenced_reset_rule_a`; `delete` -> `fenced_session_deleted`; handover holds privately -> `held_handover_unsent`; aborted `pending` intent leaves staged input valid on intact predecessor. **0 old-owner bytes ever readable by replacement.** |
| Crash AFTER `commitDeliveryAdoptionInAgentDatabase` commits (`not_sent`), BEFORE state-DB marks `completed` and BEFORE HTTP send | Boot discovers `agent_delivery_adoptions(dispatch_state = 'not_sent')` even with `delivery_queue_entries` still `pending` -> projects `delivery_queue_entries = 'completed'` idempotently AND promotes/drives the **original staged turn** once (0 duplicate input, 0 stranded promise). |
| Crash AFTER state-DB marks `completed`, BEFORE HTTP send (`dispatch_state = 'not_sent'`) | Boot discovers `agent_delivery_adoptions(dispatch_state = 'not_sent')` **even when no pending queue row remains** -> promotes and drives original staged turn once. |
| Crash AFTER pre-send CAS (`dispatch_state = 'uncertain'`), BEFORE terminal marker / confirmed egress | Queue stays `completed`; boot finds `dispatch_state = 'uncertain'` -> **NO automatic resume/resend/re-post**; creates durable OPEN `agent_interrupted_obligations` row **per batched entry** (surfaced in `/continuations`, reconstructible without state projection, never reopens `delivery_queue_entries`). |
| `T` promotes & commits pre-send `'uncertain'`, pauses -> cross-process `B` does `/reset` or handover -> `T` resumes HTTP | Pre-socket `AbortSignal` / authority check aborts before socket write; Phase 2 isolates promoted `transcript_events` rows by `owner_lineage_id` / session rotation AND Stop-on-Access-Loss fences any late reply at transcript commit (**0 old-owner input or reply bytes readable by new occupant**). |
| `T` uncertain + paused -> owner `/continuations re-elect` -> `T` resumes under the **SAME head** OR replacement attempts side effects (🌫 + DZ7/DZ8 schedule) | Old-entry PK alone cannot fence `T` or its replacement. `/continuations re-elect` inserts `T`'s `turn_run_id` into **`agent_fenced_turns`** (blocking any NEW admission by `T` at `agent-tools.before-tool-call.wrapper.ts:641-680`, `subagent-spawn-child-launch.ts:34-67`, `session-manager-append.ts:630-657`, `deliver-channel.ts:216-248`, `delivery-queue-recovery.ts:785-816`), AND the replacement inherits `root_entry_id`'s **`agent_effect_operations`** + **`agent_effect_operation_entries`** ledger: **ANY inherited (`o.turn_run_id != current_turn_run_id`) `effect_outcome = 'registered_unknown'` row without an unconsumed, unrevoked `accepted_risk` decision in `agent_effect_risk_decisions` blocks ALL replacement side effects** (read-only allowlisted inspection stays open). Late results from an already-admitted old op update that original `op_id`'s `effect_outcome` without mutating `agent_effect_risk_decisions`. |
| Unavailable / pruned transcript | NEVER treated as proof a turn did not execute -> fails closed (`interrupted_open` for an already-adopted turn; `held_unproved` for an unadopted row). |

---

## 6. Failure-Mode Handling (All Required Cases + C11 F3/F5/F6)

### 6.1 Failed/Unproved Link & Authenticated Old-Owner Recovery (C11 F1, C11 F6)
- Never dead-letter to a payload-less `failed_receipt` and never silently drop.
- Unproved and handover-held obligations stay recoverable (`obligation_state IN ('held_unproved', 'held_handover')`, `deliveryHoldReason IN ('lineage_unproved', 'handover_held')`) with payloads intact and **no expiry into payload loss**.
- `/continuations` lists both record-backed AND queue-only held obligations (non-content metadata only, omitting completed/adopted rows).
- **Authenticated recovery disposition:** Today's `/continuations reconcile <id>` (`commands-continuations.ts:199-222`) cancels quarantined brackets. For `held_handover`, `held_handover_unsent`, `held_unproved`, and `interrupted_open` obligations, apply the **single canonical principal-authorization rule** (§5.2 item 6): verify the caller's authenticated principal matches `recovery_principal_id` (captured from `admitted-run-operator-authority.types.ts:15-49`), with scoped `operator.admin` fallback — never comparing against `owner_lineage_id` or exposing/releasing old-owner payloads to a new occupant.

### 6.2 `/reset` Rule A (Scoped Strictly to Unadmitted Delegate Work)
- Covers: (1) unadmitted `running` delegate claims (`handoff IS NULL`), (2) `failed` still-owed delegate notices (`terminal_notice_pending = 'delegate-spawn-interrupted'`), and (3) already-queued unadopted `delivery_queue_entries` rows matching `continuation-spawn-interrupted:`.
- Executed atomically in `/reset` Phase 3 `BEGIN IMMEDIATE`: scrubs task/attachment bytes, stamps `obligation_state = 'held_reset_released'` + `phase = 'Held after session reset: payload released'` (preserving `status ∈ {'running', 'failed'}`), fences paused claimants **before spawn or prompt use** (not only at a late accounting CAS).
- Never applied to queued elections, `work` notices (`retry-exhausted`), or admitted children (`handoff = subagent_runs`).

### 6.3 Genuine Authority Handover & Late Old Claimant
- Handover mints a new `owner_lineage_id` and bumps `authority_epoch` (even when `(sessionId, lifecycleRevision)` is unchanged).
- A late old claimant from `(s1, r1)` is fenced **before spawn** (at claim/dispatch admission) and **before prompt exposure** (`adoptDeliveryEntryForTurnInDatabase`), as well as by CAS on `continuation_records`:
  - After proved compaction: may finish a still-current claim (CAS matches) targeting the continuing head once; never a superseded revision.
  - After `/reset` or handover: fenced before launching a child or exposing bytes.

### 6.4 Rejected Write / Persisted-Plan-Without-Admitted-Child Compensation & Forward Repair (C11 F3)
In `src/auto-reply/continuation/delegate-dispatch.ts:856-885`:
1. Keep `continuation_records` in `status = 'running'` with `spawnAttempt.childRunId` durably recorded (never `status = 'succeeded'` yet).
2. Persist planned chain state (`params.persistChainState`) stamped with `plannedChildRunId = childRunId`.
3. Call `result.confirmAccepted()` (`subagent-spawn-contract.ts:153-161`, backed by `confirmSubagentSpawnAcceptanceWrite` at `subagent-registry-spawn-acceptance-writes.ts:76-94`, which checks exact registration, rejects `acceptedSpawnRollback`, and disarms `spawnAcceptance`):
   - **`"confirmed"`:** Commit `commitPendingDelegateSpawnAcceptance` (`status = 'succeeded'`, `handoff = { target: 'subagent_runs', childRunId }`) and `commitPlannedChainState`. If the final custody CAS fails after `"confirmed"`, **NEVER requeue or roll back a running child** — converge **forward-only** by exact `(recordId, spawnAttempt.childRunId)` against `confirmSubagentSpawnAcceptanceWrite`'s durable outcome (Row 2b).
   - **`"refused"` (or `persistChainState` throws):** Run `result.rollbackAccepted()`, **compensate** the requester's persisted chain plan (`rollbackPlannedChainState` reverting the pre-hop chain count when `plannedChildRunId === childRunId` and `subagent_runs` has no confirmed child), and transition the `running` record to `failed` / `requeued` (`dispatched = 0`, no `succeeded` handoff).
   - **`"uncertain"` (or crash between `persistChainState` and final custody commit — including crash BEFORE `continuation_records` reflects `planPersisted`):** **Never requeue a possibly running child.** Boot / reset recovery reconciles BOTH `continuation_records` (`spawnAttempt.childRunId`) AND any requester session `persistedChainState.plannedChildRunId` against `confirmSubagentSpawnAcceptanceWrite`'s durable outcome:
     - Child **confirmed & disarmed** -> forward-only repair to Row 6 (`status = 'succeeded'`, `handoff = subagent_runs`) with **0 duplicate spawn** and **0 double chain charge** (idempotent via `plannedChildRunId`).
     - Child **still armed / ambiguous** -> run `confirmSubagentSpawnAcceptanceWrite` / rollback owner (do NOT treat mere row existence as confirmed!).
     - Child **absent / rolled back** -> compensate requester's persisted chain plan (exact hop reverted once) and settle once to Row 8 (`failed` + `delegate-spawn-interrupted`).

### 6.5 Multi-Hop Convergent Payload Transfer (C11 F5)
Inside the same `BEGIN IMMEDIATE` transaction that deletes or scrubs a `continuation_records` row referencing `attachment_id`:
1. Mint a unique monotonic **`transfer_intent_id`** (UUIDv7), coalesce `authorized_holder_ids_json` (union of any prior intent's `authorized_holder_ids_json` + `{ releasingRecordId }` + surviving holder IDs for `attachment_id` — exact holder provenance, never trusting arbitrary non-live `recordId`s!), and query surviving `continuation_records` rows referencing `attachment_id`:
   - **If `count > 0`:** Pick a currently surviving `nextRecordId` and execute `INSERT OR REPLACE INTO continuation_payload_transfers(attachment_id, transfer_intent_id, owner_key, authorized_holder_ids_json, target_record_id, updated_at) VALUES (?, transferIntentId, ownerSessionKey, authorizedHolderIdsJson, nextRecordId, now)`.
   - **If `count === 0`:** Execute `INSERT OR REPLACE INTO continuation_payload_transfers(attachment_id, transfer_intent_id, owner_key, authorized_holder_ids_json, target_record_id, updated_at) VALUES (?, transferIntentId, ownerSessionKey, authorizedHolderIdsJson, NULL, now)` (pending zero-holder unlink).
2. Serialize **ALL** filesystem writers/deleters of `attachment_id` through one per-attachment queue; inside the queue, **reselect the current `continuation_payload_transfers` row** from SQLite before acting (retaining the intent on any unknown/failed I/O):
   - **When `target_record_id IS NOT NULL`:** Read payload file; verify exact authorized provenance (`parsed.ownerKey === intent.owner_key` AND `parsed.recordId ∈ authorized_holder_ids_json`). If `parsed.recordId === intent.target_record_id` -> **already converged (idempotent success!)**; else rewrite `recordId = intent.target_record_id`. Conditionally delete intent `WHERE attachment_id = ? AND transfer_intent_id = ?`.
   - **When `target_record_id IS NULL`:** Re-check SQLite surviving count === 0; verify exact authorized provenance (`parsed.ownerKey === intent.owner_key` AND `parsed.recordId ∈ authorized_holder_ids_json`), unlink file, then conditionally delete intent `WHERE attachment_id = ? AND transfer_intent_id = ?`.

---

## 7. Complete State and Transition Table

Every continuation record, fold cohort, subagent run, and delivery-queue state is placed below, including `"Held after session reset: payload released"`, restart while held, persisted-plan-without-admitted-child (`Row 2b`), and `openclaw#1615`. **`obligation_state` is THE authoritative discriminator** for held vs terminal visibility and pruning.

| # | Entity & State | Durable Representation | Same-Owner Swap (Compaction / Restart / Runtime Swap) | `/reset` or `/new` (Head Swap) | Genuine Authority Handover | Session `delete` | `/continuations` & Pruning |
|---|---|---|---|---|---|---|---|
| 1 | **Delegate / Work `queued`** | `continuation_records`: `status='queued'`, bound `owner_lineage_id` at creation | Survives; rebinds to continuing head via O(1) `match_successor` (any hop count) | Survives (`survivesHeadSwap=true`); queued elections kept | Held (`obligation_state='held_handover'`); not dispatched to new owner | `status='cancelled'`, payload released | Listed live; `cancel`: `cancelled` + release |
| 2 | **Delegate `running` (active unadmitted claim)** | `status='running'`, `handoff=NULL`, `obligation_state IS NULL`, payload intact | **In-process compaction / runtime swap:** active claimant continues if `match_successor`; stale claimant fenced before spawn & by CAS. **Clean Gateway restart (kills in-process claim):** `runContinuationCustodyBoot` / `delegate-dispatch` recovery checks `spawnAttempts` & `subagent_runs`: child admitted -> Row 6; no child & `match_current`/`match_successor` -> boundary-1 requeue (Row 1) or boundary-2/3 `failed` + `delegate-spawn-interrupted` (Row 8); ambiguous cold boundary -> **Row 5 (`openclaw#1615`)**. | **Rule A:** transitions to Row 3 (`obligation_state='held_reset_released'`), payload scrubbed atomically; claimant fenced before spawn | Transitions to `held_handover` (payload retained for original owner; claimant fenced before spawn) | `status='cancelled'`, payload released | Listed live; `cancel`: `cancelled` + release |
| 2b | **Delegate `running` — Plan Persisted, Acceptance Pending / Refused / `uncertain`** (C11 F3) | `status='running'`, `handoff=NULL`, `spawnAttempt.childRunId` set, `planPersisted=true`, requester `plannedChildRunId=childRunId` | `"confirmed"` -> Row 6 (CAS failure after confirm converges forward-only, never requeues). `"refused"` -> `rollbackAccepted()` + compensate persisted plan + `failed`/`requeued` (`dispatched=0`). `"uncertain"` or crash/restart (even before `planPersisted`) -> boot checks `confirmSubagentSpawnAcceptanceWrite` (`subagent-registry-spawn-acceptance-writes.ts:76-94`): confirmed & disarmed -> forward repair to Row 6 (0 double charge); armed/ambiguous -> reconcile via acceptance owner; absent/rolled back -> compensate exact hop + settle once to Row 8. | If child absent/rolled back -> compensate plan + Rule A scrub to Row 3; if confirmed & disarmed -> forward repair to Row 6 (survives `/reset`); if armed -> reconcile via acceptance owner | If child absent/rolled back -> compensate plan + `held_handover`; if confirmed & disarmed -> Row 6 (return held under `handover_held`) | Compensate plan; stop child if present; `status='cancelled'` (if unadmitted) | Listed live/recovering; excluded from pruning |
| 3 | **Held after session reset: payload released** (Row 2 / Rule A — covers BOTH `running` claims AND Rule-A-scrubbed `failed` owed delegates) | `status IN ('running','failed')`, `handoff=NULL`, `terminal_notice_pending=NULL`, **`obligation_state='held_reset_released'`**, `phase='Held after session reset: payload released'`, `attachment_id=NULL`, `task='[released on session reset]'` | Stays in Row 3 (no spawn, no notice, payload remains absent; keyed on `obligation_state='held_reset_released'`, never drops into Row 13) | Idempotent no-op (remains Row 3) | Remains Row 3 (non-content custody only) | `status='cancelled'`, `obligation_state='refused'` | Listed as held via `obligation_state` (non-content); **excluded from pruning**; `cancel`: `cancelled` |
| 4 | **Restart while held** (Row 3 across Gateway restart, incl. upgraded pre-migration DB backfilled per §2.5) | Same durable row as Row 3 on reboot (`custody-boot.ts` keys exclusively on `obligation_state`) | **Stays held in Row 3**; boot recovery does NOT re-claim, re-spawn, or emit a notice; paused pre-crash claimant is dead/fenced | Idempotent no-op | Remains Row 3 | `status='cancelled'`, `obligation_state='refused'` | Listed as held via `obligation_state` (non-content); **excluded from pruning** |
| 5 | **Cold-crash held row (`openclaw#1615`)** | Ambiguous cold-crash row (separate hold predicate — can have a matching head, not merely `unproved` lineage) | **Owned by `openclaw#1615`, after GATES.** Preserves fail-closed invariant: never auto-dispatches or leaks payload; held recoverably (`obligation_state='held_unproved'` or `#1615` hold predicate) until `#1615` rules run. | **Owned by `openclaw#1615`, after GATES** (Rule A scrub if unadmitted `running` delegate claim) | **Owned by `openclaw#1615`, after GATES** (remains held, never delivered to new owner) | `status='cancelled'` | Listed as held via `obligation_state`; **excluded from pruning**; `cancel`/`reconcile` per `#1615` |
| 6 | **Delegate `succeeded` + `handoff = subagent_runs`** (admitted child — permanent handoff) | `status='succeeded'`, `handoff={target:'subagent_runs', childRunId}` | Survives; child return resolves each recipient's continuing head via O(1) `match_successor` and adopts once via `delivery_adoption_receipts` | Survives (admitted child keeps accounting & reconciles; never scrubbed by Rule A) | Child completes; return held (`handover_held`) for original owner | **Permanent handoff stays `succeeded`** (`custody-store.kernel.ts:219-235`); child is stopped/reconciled at `subagent_runs` without reopening source | Listed if child live; `cancel` stops child |
| 7a | **`post_compaction` staged / claimed (before handoff)** | `kind='post_compaction'`, `status IN ('queued','running')`, `handoff=NULL` | Follows `match_successor` to continuing head | `status='cancelled'` (`survivesHeadSwap=false` for post-compaction shards), payload released | Held (`held_handover`), not dispatched to new owner | `status='cancelled'`, payload released | Listed live; `cancel`: `cancelled` |
| 7b | **`post_compaction` `succeeded` + `handoff = session_delivery_queue`** | `kind='post_compaction'`, `status='succeeded'`, `handoff={target:'session_delivery_queue', entryId}` | Queue entry follows `match_successor` to continuing head | Sets `cancel_requested_at = now` if child unaccepted (fences drain; permanent handoff stays `succeeded`) | Held (`handover_held`), not spawned under new owner | Sets `cancel_requested_at = now`; queue entry dead-lettered | `cancel`: sets `cancel_requested_at` |
| 8a | **Failed delegate with owed notice** (`delegate-spawn-interrupted`) | `kind='delegate'`, `status='failed'`, `terminal_notice_pending='delegate-spawn-interrupted'`, `obligation_state='owed'` | Settles atomically (`BEGIN IMMEDIATE`) to continuing head once; if `transition_in_flight` -> defers; if `unproved` -> `held_unproved` (payload retained) | **Rule A:** scrubbed to **Row 3** (`status='failed'`, `terminal_notice_pending=NULL`, `obligation_state='held_reset_released'`) — stays visible in `/continuations`! | Kept recoverable: `obligation_state='held_handover'`, payload & `terminal_notice_pending` preserved | `status='cancelled'`, `terminal_notice_pending=NULL`, `obligation_state='refused'`, payload released | Listed as held when `obligation_state LIKE 'held_%'`; **excluded from pruning** |
| 8b | **Failed work with owed notice** (`retry-exhausted`) | `kind='work'`, `status='failed'`, `terminal_notice_pending='retry-exhausted'`, `obligation_state='owed'` | Settles atomically (`BEGIN IMMEDIATE`, `scope='work_notice'`) to continuing head once; if `unproved` -> `held_unproved` | **Kept across `/reset` head swap** (`session-reset.ts:64-78,159`; NOT subject to delegate Rule A scrub and NOT cancelled on head swap) | Kept recoverable: `obligation_state='held_handover'` | `status='cancelled'`, `terminal_notice_pending=NULL`, `obligation_state='refused'` | Listed as held when `held_*`; **excluded from pruning** |
| 9 | **Bracket-election quarantine** | `status='failed'`, `ended_at=MAX_SAFE_INTEGER`, `phase='Bracket election quarantined'` | Remains quarantined across swaps/restarts | Remains quarantined (excluded from Rule A & auto-cancel) | Remains quarantined | Remains quarantined unless explicit delete-cleanup | `reconcile`: `status='cancelled'`, `ended_at=now` |
| 10 | **`continuation_fold_cohorts`: `unpaid` / `paying` / `paid` / `held`** | `continuation_fold_cohorts.state IN ('unpaid','paying','paid','held')` | `unpaid`/`paying` continue payment against proved continuing head; `paid` terminal no-op; `held` (incl. R20/R21) remains held across cold restarts | `unpaid`/`paying`/`held` preserved (never erased or marked paid); `paid` no-op | `unpaid`/`paying` transition to `held` (no unauthorized payment to new occupant); `held` stays held; `paid` no-op | Cleaned on session delete | `held` listed in `/continuations` (non-content) |
| 11 | **Refused `subagent_runs` completion** | `subagent_runs`: `delivery.status='discarded'`, `suppressCompletionDelivery=true`, `completion!=NULL` | Remains held | Remains held | Remains held (no leak to new occupant) | Purged on session delete | Listed in `/continuations` (non-content) |
| 12a | **Work `running` (active wake turn)** | `kind='work'`, `status='running'` | Continues / recovers if `match_successor` | `status='cancelled'` (`survivesHeadSwap=false` for running work) | `status='cancelled'` / fenced | `status='cancelled'` | Listed live; `cancel`: `cancelled` |
| 12b | **Work `succeeded` (no handoff)** | `kind='work'`, `status='succeeded'`, `handoff=NULL` | Terminal no-op | Terminal no-op | Terminal no-op | Terminal no-op | Terminal; eligible for normal pruning |
| 13 | **Terminal `cancelled` / `cancel_requested` / settled `failed`** | `status IN ('cancelled','failed')` AND `terminal_notice_pending IS NULL` AND **`(obligation_state IS NULL OR obligation_state NOT IN ('owed','enqueued_for_adoption','held_reset_released','held_unproved','held_handover','interrupted_open'))`** (or `cancel_requested_at IS NOT NULL` fencing terminalization) | Terminal no-op | Terminal no-op | Terminal no-op | Terminal no-op | Not listed as live/held/open; eligible for normal pruning (**ALL open/held states excluded by the single canonical predicate!**) |
| 14 | **`delivery_queue_entries`: `pending` / `completed` tombstone / `failed` receipt (projected from `openclaw-agent.sqlite`'s `agent_delivery_adoptions`)** | `delivery_queue_entries.status` + `deliveryHoldReason` + authoritative `agent_delivery_adoptions` (`dispatch_state`) + `agent_interrupted_obligations` | `pending`: `match_current`/`match_successor` -> wake handle -> ONE `openclaw-agent.sqlite` `BEGIN IMMEDIATE` (`commitDeliveryAdoptionInAgentDatabase`: lease CAS + journal/head/epoch check + private `agent_staged_delivery_inputs` + `agent_delivery_adoptions(dispatch_state='not_sent')`) -> state DB projects from receipt. Pre-send promotes staged input into `transcript_events` and CASes `'not_sent' -> 'uncertain'`. Boot auto-carries ONLY `'not_sent'`; ANY `'uncertain'` without terminal marker + sealed confirmed egress inventory creates a durable OPEN `agent_interrupted_obligations` row per batched entry (**NO auto-resume/resend**). `transition_in_flight` -> defers; `unproved` -> `pending` + `lineage_unproved` (**never expires into payload loss**). | `reset_hold` expires after `CONTINUATION_RESET_HOLD_MAX_MS`; Rule A unadmitted delegate notice of `from_owner_lineage_id` scrubbed at `/reset` Phase 2/3 (`agent_staged_delivery_inputs` deleted -> `fenced_reset_rule_a`, projected to `held_reset_released`). | `pending` + `handover_held` (**never expires into payload loss**; staged input held privately as `held_handover_unsent`; already-promoted input isolated by `owner_lineage_id` + fresh `current_session_id` rotation so **0 bytes readable by new occupant**; recoverable by authenticated old owner). | `pending` of `from_owner_lineage_id` dead-lettered (`session deleted`; staged inputs -> `fenced_session_deleted`); tombstones/receipts preserved for dedup. | Held queue-only rows & open `agent_interrupted_obligations` listed in `/continuations` (per batched entry); `completed` terminal rows never listed as suppressed. |

---

## 8. Call-Site Inventory (Complete Cutover, Source-Verified)

*(Note: `openclaw-modeb-reds` is not indexed in the local GitNexus server — indexed `openclaw` repos predate Round 2–5 symbols — so every call site below was verified via repository-wide ripgrep and direct source reads.)*

### 8.1 Schema, Upgrade Catalog & State DB (`openclaw-state.sqlite`)
1. `src/state/openclaw-state-schema.sql` & `scripts/lib/sqlite-schema-inputs.mts` (`:66-85, :160-184`) — Add `session_owner_heads`, `session_owner_lineage_members`, `session_owner_transition_intents`, `session_owner_lineage_edges`, `delivery_adoption_receipts`, `continuation_payload_transfers`, `continuation_records` columns + §2.5 state-v42 additive fork era, collision discriminator, `withLegacyContinuationLineage` reverse transform, `state-before-continuation-lineage` catalog era, and `phase -> obligation_state` backfill.
2. `src/auto-reply/continuation/custody/session-owner-lineage.kernel.ts` *(new focused kernel module)* — `ensureSessionOwnerHeadInDatabase`, `beginSessionOwnerTransitionIntentInDatabase`, `finalizeSessionOwnerTransitionInDatabase`, `abortSessionOwnerTransitionIntentInDatabase`, `resolveSameOwnerHeadInDatabase` (O(1) membership + `transition_in_flight` fence + explicit `ResolutionScope`).
3. `src/auto-reply/continuation/custody/custody-record-codec.ts` — Encode/decode `ownerLineageId`, `originAuthorityEpoch`, `originResetGeneration`, `obligationState`.
4. `src/auto-reply/continuation/custody/custody-store.types.ts` & `custody-store.worker-contract.ts` — Add transition-intent, lineage, and pre-exposure adoption commands; remove cross-DB `assertBeforeCommit`.
5. `src/auto-reply/continuation/custody/custody-store.worker-handoffs.ts` (`:58`) — Update `settleContinuationNoticeInDatabase` with scoped `resolveSameOwnerHeadInDatabase` inside `BEGIN IMMEDIATE`.
6. `src/auto-reply/continuation/custody/custody-store.worker.ts` (`:527-535` pruning + commands) — Exclude ALL open/held states via the single canonical predicate `obligation_state IN ('owed','enqueued_for_adoption','held_reset_released','held_unproved','held_handover','interrupted_open')` from terminal pruning; wire transition-intent, Rule A scrub (incl. queued delegate notices), projection from `agent_delivery_adoptions`, and convergent `continuation_payload_transfers`.
7. `src/auto-reply/continuation/custody/custody-store.ts` (`:496`) — Remove `assertBeforeCommit`; run convergent payload transfer replay after commit and on reconcile.
8. `src/auto-reply/continuation/custody/custody-payload-store.ts` (`:179-240`) — Convergent, per-attachment serialized `transferContinuationCustodyPayloadOwnership` and zero-holder `releaseContinuationCustodyPayload` with `authorized_holder_ids_json` provenance and conditional intent deletion (`WHERE attachment_id = ? AND transfer_intent_id = ?`).

### 8.2 Identity-at-Source & Lineage Writers (Cross-DB 3-Phase Protocol)
9. `src/agents/embedded-agent-runner/compaction-successor.ts` (`:196`) — 3-phase `'compaction'` intent protocol (covers `cli-compaction.ts:526`, `compaction-runtime.ts:600`, `compact.queued-execution.ts:420`).
10. `src/config/sessions/session-accessor.sqlite-owner.ts` (`:142-186`), `session-sharing-store.native.ts` (`:303-305`), `session-accessor.sqlite-entry-mutation.ts` (`:118-135`), `session-accessor.sqlite-entry-store.ts` (`:91`) — 3-phase `'handover'` / `'delete'` / `'runtime_swap'` intent protocol for owner reassignment, visibility narrowing, member removal, deletion, and any head-rotating runtime swap (recording `transition_intent_id` at the agent-DB commit).
11. `src/gateway/session-reset-service.ts` (`:981-999`, **pre-commit Phase 1 owner**) & `src/auto-reply/continuation/session-reset.ts` (`:185, :196`) — Install Phase 1 intent BEFORE the lifecycle commit; finalize Phase 3 atomically scrubbing unadmitted delegate claims, failed owed delegates, AND queued unadopted delegate interrupted notices scoped strictly to `from_owner_lineage_id`.
12. `src/auto-reply/continuation/custody-boot.ts` — Run `reconcileTransitionIntents` on startup; run automatic provable pre-lineage rebinding (§2.5); key held-claim / Row 3 / Row 4 recovery exclusively on `obligation_state`; reconcile Row 2b via `confirmSubagentSpawnAcceptanceWrite` (`subagent-registry-spawn-acceptance-writes.ts:76-94`); drain `continuation_payload_transfers`.

### 8.3 Producers, Post-Compaction, Notices, Delivery & Prompt Adoption
13. `src/auto-reply/continuation/delegate-store.ts` & work creation (`work-store.ts`, `work-dispatch-execution.ts`) — Bind `ownerLineageId` / `authorityEpoch` / `originResetGeneration` at election creation; compare on claim and stamp `claimResetGeneration = head.reset_generation` (never mint lineage by key); carry identity on `retry-exhausted` work debt.
14. `src/auto-reply/continuation/delegate-dispatch.ts` (`:856-885`) & `delegate-spawn-acceptance.ts` (`:19-30`) — §6.4 / Row 2b ordering: `persistChainState` (`plannedChildRunId`) + `confirmAccepted` (`confirmSubagentSpawnAcceptanceWrite`) before `commitPendingDelegateSpawnAcceptance`, with compensation on `"refused"` and forward-only repair on `"confirmed"`/`"uncertain"`.
15. `src/auto-reply/continuation/delegate-spawn-interrupted.ts` (`:85-175`), `work-terminal-notice.ts` (`:114-140`), `bracket-election-quarantine.ts` (`:93, :260`) — Pass bound `expectedOwnerLineage` and explicit `ResolutionScope` into atomic `settleContinuationNotice`.
16. `src/auto-reply/reply/post-compaction-delegate-dispatch.ts` (`:466-489`), `src/auto-reply/continuation/delegate-store-post-compaction.ts` (`:251-296`), `delegate-dispatch-recovery.ts` (`:463`), `src/auto-reply/reply/post-compaction-delegate-acceptance.ts` (`:29-65`) — Carry `expectedOwnerLineage` across both no-`flowId` enqueues and staged releases; never silently drop legacy entries lacking metadata (enqueue as `deliveryHoldReason = 'lineage_unproved'`).
17. `src/agents/subagent-announce.continuation-return.ts` (`:154-187, :245-263`) & `src/agents/subagents/announce/targeting.ts` (`:179-205, :280-330`) — Bind per-recipient `(recipientSessionKey, recipientOwnerLineageId, recipientOriginOccurrence, recipientAuthorityEpoch)` and deterministic delivery ID for every fanout/tree target (including silent direct returns) and fence immediate enqueues.
18. `src/infra/session-delivery-queue-codec.ts` (`:116, :341`), `session-delivery-queue-storage.ts`, `session-delivery-queue.worker.ts` (`:252-270`) — Add `expectedOwnerLineage`, `deliveryHoldReason`, `prepareDeliveryReplayInDatabase`, and `adoptDeliveryEntryForTurnInDatabase` + `delivery_adoption_receipts`.
19. `src/gateway/server-restart-sentinel-delivery.ts` (`:264-375`), `continuation-wake.ts` (`:181-237`), `session-system-events.ts` (`:166-196`), `session-system-event-adoption.ts` (`:85-141`), `managed-delivery-turn-lifecycle.ts` (`:59-115`), `src/agents/sessions/session-manager-append.ts` (`:630-657`), `src/gateway/session-transcript-archive-reader.ts` (`:71-76, :90-110`), `src/infra/outbound/deliver-channel.ts` (`:224-248`), `src/infra/outbound/delivery-queue-recovery.ts` (`:784-816`), `src/infra/outbound/deliver-queue.ts` (`:410-415`), `src/infra/outbound/deliver-queue-execute.ts` (`:215-229`), and `src/agents/admitted-run-operator-authority.types.ts` (`:15-49`) — Enforce `agent_fenced_turns` + `agent_effect_operations` write-ahead registration across all callable non-allowlisted tools, child spawns, transcript appends, and live/recovered outbound sends; enforce `owner_lineage_id` filtering across all transcript/archive readers.
20. `src/auto-reply/reply/commands-continuations.ts` (`:65-135, :199-275`) — Query `openclaw-agent.sqlite` (`agent_interrupted_obligations`, `agent_interrupted_obligation_dimensions`, `agent_effect_operations`, `agent_delivery_adoptions`) AND `openclaw-state.sqlite` directly under the single canonical `recovery_principal_id` / scoped `operator.admin` authorization rule for `list`, `inspect`, `re-elect`, `dispose-op`, `release`, `resolve`, and `cancel`.

---

## 9. Planned Verification Matrix (Post-Approval)

Once approved, implementation will ship with RED->GREEN tests + `--revert-proof` for every invariant:
- **(a) Compaction rotation (1 hop and >64 hops, e.g. 70 compactions):** unadopted interrupted notice (record-backed AND queue-entry) + child return deliver **exact once** to continuing head via O(1) `session_owner_lineage_members` (C11 F1 + 🩸 C).
- **(b) Restart & runtime swap:** clean restart (incl. Row 2 attempt recovery) and runtime swap deliver once; distinct tests for sparse->known and known `r1`->different known `r2` without proved edge (refusal) vs with proved edge (delivery) (C9 F6).
- **(c) Multi-branch tree fanout & lost child:** per-recipient authority for parent/sibling/grandchild (incl. silent direct return); one lost child records outcome only; **1 adopted outcome per surviving authorized recipient**, 0 to replacement owners, including second replay after restart.
- **(d) Cross-DB transition-intent fence, agent-only Phase-1 orphan, interposed settlement, already-aborted intent recovery, and reconcile vs paused Phase 2 writer:** interpose settlement between Phase 1 and Phase 2/3 -> fenced (`transition_in_flight`), never certifies old head; **agent-only Phase-1 orphan** (crash after agent-DB `session_transition_journal(status='pending')`, before state-DB intent exists + late writer resuming after -> journal scan aborts using stored predecessor/kind, late writer atomically rejected); simulated crash between Phase 2 and Phase 3 auto-recovers via `reconcileTransitionIntents` and settles once to new head; reconcile racing a resumed paused Phase 2 writer (both orders + crash after `'aborted'` before deleting state intent) (C11 F2 + 🩸 + 🌊 + DZ1–DZ4).
- **(e) Decisive independent-process single-agent-DB adoption fixtures, send-state contract, and channel egress dedup (two independent OS processes sharing the same disposable stores!):**
  - **Two independent processes racing lease takeover (`fencing_generation = 1` vs `2`) and transcript append on the same `entry_id`:** Process B takes over the lease (`fencing_generation = 2`) and commits `agent_delivery_adoptions(entry_id PRIMARY KEY)`; slow-but-LIVE Process A (`fencing_generation = 1`) fails atomically at the first-statement lease CAS AND is blocked by `UNIQUE(entry_id)` (0 duplicate user turn, 1 canonical adoption row).
  - **Interposed `prepare(T)` -> cross-process revoking writer writes `session_transition_journal(status='pending')` in `openclaw-agent.sqlite` first -> `T` attempts commit:** Blocked inside ONE agent-DB `BEGIN IMMEDIATE` (0 stale bytes persisted or sent).
  - **Crash after `openclaw-agent.sqlite` commit / before `openclaw-state.sqlite` settle (including 🌻's `gen N commits -> state settle crashes -> gen N+1 attempts adopt`, `A adopts -> crash before settle -> handover to B -> reconcile`, AND `A adopts -> projection crash -> compaction B -> repeated reconcile`):** `gen N+1` reconciles the existing `agent_delivery_adoptions(entry_id)` row (**1 canonical receipt and 1 private staged input per entry, 0 readable `transcript_events` appends** until permitted promotion!); handover to B projects **A's immutable `adopted_*` identity** (0 bytes to B); compaction to B projects **A's immutable `adopted_*` identity** while dispatch targets B's `dispatch_target_*`.
  - **Crash after provider dispatch / before recording its outcome (`dispatch_state = 'uncertain'` — explicitly splitting never-dispatched, possibly-dispatched, mid-tool-loop, unknown-egress, and confirmed-returned):**
    - Never-dispatched (`not_sent`) -> automatic forward carry on intact/compacted continuing head (exact 1 send).
    - Possibly-dispatched (`uncertain`, **including crash after pre-send CAS / before socket write** — never treated as unsent!), mid-tool-loop (`tool_use` persisted -> tool effect commits -> crash before tool result persisted), **terminal error + unknown egress** (must stay `interrupted_open`, never `sent_failed`!), and unknown-egress (`runTerminal` recorded, egress unproven) -> **NO auto-resume/resend/re-post**; durable OPEN `agent_interrupted_obligations` row created **per batched member** (survives restart + compaction, discoverable even if notification fails, reconstructible without state projection).
    - Confirmed-returned (`runTerminal` + sealed `agent_turn_effect_inventory` with all registered ops in `('not_required', 'confirmed_succeeded')`) -> `sent_completed` (terminal no-op).
    - **Operation-level write-ahead ledger & decisive re-election schedules (🍃 + 🌊 + 🩸 + 🌻 + 🌫 + DZ7):**
      - **RELEASE RULE (immutable `effect_outcome` vs append-only `agent_effect_risk_decisions`, transitive `root_entry_id`, and batched attribution):** Effect -> lost ack -> owner re-elects -> replacement writes a DIFFERENTLY WORDED post OR invokes a DIFFERENTLY NAMED write tool -> BLOCKED at effect admission by `agent_effect_operations` + `agent_effect_operation_entries` + `agent_effect_risk_decisions`; `abandoned` keeps blocking and revokes any unconsumed `accepted_risk` grant (`revoked_by_decision_id`); `accepted_risk` leaves `effect_outcome = 'registered_unknown'` immutable and records `consumed_by_op_id` on every consumed grant; read-only inspection/reconciliation stays open! **Explicit schedules:** (1) two posts to one target (`op_1` confirmed, `op_2` `registered_unknown`) -> reworded replacement post -> both rows kept, replacement blocked (🌊); (2) batched turn + replacement-of-replacement (`root -> repl1 -> repl2`) + later rebatching -> union of `root_entry_id`s preserves op<->member dependency across generations (🌫 + 🩸).
      - **Unclassified tool fails closed** (only explicit read-only allowlist skips the ledger); **fence check + registration commit atomically in their own txn BEFORE invocation** (`registered_unknown` after crash = POSSIBLY ISSUED, never presumed unsent!).
      - **Ack lost -> re-elect -> admitted old effect lands -> late result updates original `op_id`** (0 new admissions by fenced `T`; replacement blocked on unaccepted unknown effects); **terminal error + unknown effect** stays `interrupted_open` (never `sent_failed`); **sealed inventory** refuses additions after `sealed = 1` and silent members register explicit `'not_required'`.
      - **Rev-14 witnesses (W1–W11 + W6b + W6c + abandon-before-consume + W8 race + W8c + W8d + W9a/W9b + W10b + W11b + W11c):**
        - **W5:** runner-assigned `(turn_run_id, seq)` reused by in-process retry finds existing `op_id` and refuses re-invocation, while two model responses both emitting `call_1` receive distinct runner `seq`s (`t1:1`, `t1:2`) and a distinct nested child launch is admitted.
        - **W6, W6b, W6c & abandon-before-consume:** `W6b` two inherited unknowns (`op1` + `op2`) -> atomic consume-all sets `consumed_by_op_id = new_op_id` on BOTH grants so reconciling `op1` while `op2` stays unknown leaves NO leftover grant (retry blocked); `W6c` grant bound to immutable `pending_action_id_X` + `payload_digest_X` blocks a different write `Y` on the **same** target AND blocks changed bytes; `abandon`-before-consume sets `revoked_by_decision_id` and refuses admission while consume-before-`abandon` preserves the consumed receipt.
        - **W7:** `/continuations cancel <entry_id>` refuses paused shared `{A, B}` work while a newly constructed genuinely `{B}`-only action (including nested child launches carrying `{B}`) proceeds.
        - **W8, W8 race, W8c & W8d:** tool times out mid-turn -> ONE `BEGIN IMMEDIATE` CASes `WHERE op_id = ? AND in_flight_active = 1 AND effect_outcome = 'registered_unknown'` and (only if `changes() === 1`) sets `has_ended_unknown = 1` (zero race window) -> model re-emits the same call -> refused atomically, turn ends `interrupted_open` with 1 unknown op; **W8c (concurrent parallel sibling):** op1 & op2 claimed before barrier, op1 times out (`has_ended_unknown = 1`) -> op2 stays claimed & visible (`registered_unknown`, `in_flight_active = 1`, inventory `sealed = 0`), while op3 attempted after the barrier is refused; **W8d (success vs timeout raced in BOTH orders):** (1) late `confirmed_succeeded` (`in_flight_active = 0`) lands before the timeout write -> timeout CAS matches `changes() === 0`, late success is preserved, `has_ended_unknown` stays `0`, turn keeps running; (2) timeout lands first (`changes() === 1`, `has_ended_unknown = 1`, further admission refused) -> late `confirmed_succeeded` updates original `op_id`'s outcome without unsetting the barrier!
        - **W9a & W9b (paired restart controls + terminal-first guard + canonical two-level crash-before-terminal-write reconciliation):** **W9a** possibly-dispatched `uncertain` turn -> restart fences `old_execution_turn_run_id` in `agent_fenced_turns(restart_no_resume)` -> queued callbacks/redeliveries refused at admission, skips terminal/owner-disposed entries (`sent_completed`, `resolved_by_owner`, `cancelled_by_owner`, including a `sent_completed` sibling beside an unknown sibling!), **reuses the canonical two-level terminal-aware settlement rule** (`__openclaw.runTerminal === true` + `sealed = 1` + `COUNT(DISTINCT op_id) = expected_op_count` + exact DDL `effect_outcome` vocabulary: silent `'not_required'` member + crash-before-terminal-write -> `sent_completed`, proved `'confirmed_failed'` -> `sent_failed`, sealed-without-`runTerminal` -> `interrupted_open`, unsealed/unknown -> `interrupted_open`); **W9b** positively never-dispatched `not_sent` staged turn (incl. mixed-member turn with one cancelled member, **same-boot second worker scanning AFTER worker 1 commits `T0 -> T1`** excluded by `execution_boot_epoch < current_boot_epoch` vs **real next restart** (`current_boot_epoch + 1`) transferring `T1 -> T2`, and **post-transfer fencing targeting `T1` (`execution_turn_run_id`) while state-DB projection retains immutable `T0` (`adopted_turn_run_id`)**!) -> dead `old_execution_turn_run_id` fenced, CAS on `(execution_turn_run_id, execution_turn_generation, execution_boot_epoch < current_boot_epoch)` transfers surviving `not_sent` members to **exact ONE** fresh `new_execution_turn_run_id` and carries once without stranding!
        - **W10 & W10b (construction-time contributor-set trustworthiness):** mixed `{A, B}` context defaults to `C = M(turn_run_id)`; omitting `A` at construction (**W10b**) or at claim (**W10**) -> refused; after cancelling `A`, shared-context work refuses while an independently attributable runner-owned `{B}`-only subturn (including nested child launches) proceeds!
        - **W11, W11b & W11c (same `pending_action_id` re-entry + `UNIQUE(pending_action_id)` one-claim binding across ALL routes incl. `adoptedWithoutReceipt`):** after `accept-risk --for-action <pending_action_id>`, runner reloads the frozen row directly from `agent_pending_blocked_actions`, recomputes and asserts SHA-256 equality with `payload_digest_sha256`, and re-enters admission with the exact same `pending_action_id` (tampered payload digest -> refused!); **W11b:** approved `pending_action_id = X` binds to **exact ONE** claim (`UNIQUE(pending_action_id)`), so a redelivered callback for the same `X` after `op_1` succeeds AND after inherited unknowns reconcile finds existing `op_1` (`confirmed_succeeded`) without allocating a new `seq` or issuing twice (plus control where predecessor reconciles BEFORE first re-entry of `X` -> first re-entry claims `op_1`, second finds `op_1`); **W11c:** an approved pending action re-entering via the non-transcript `adoptedWithoutReceipt` route goes through the **same single canonical claim owner** (binding `pending_action_id = ?`, never hard-coded `NULL`) so a second/redelivered `adoptedWithoutReceipt` entry finds the existing `op_id` and never creates two ops!
      - **Authorized-owner `/continuations` inspection & disposition (3-branch `re-elect` CAS, `dispose-op accept-risk|abandon`, `release`, `resolve`/`cancel` with disposition-aware projection, `agent_interrupted_obligation_dimensions` CHECK with `'[]'` & typo `'egres'`, and 🌫's same-head live-turn fence)**.
  - **Adopted-but-unsent & promoted-on-handover custody (`pending -> compaction -> staged delivery`, `adoption -> handover/reset -> independent replacement reader BEFORE old sender wakes up -> restart`, AND `uncertain -> interrupted_open -> handover -> cold restart -> replacement reads SessionManager/chat.history/archive/prompt`):** Pre-send defers on `pending`; compaction rebinds `dispatch_target_*` in Phase 2 and delivers on the continuing head; `/reset` Rule A deletes private staged input in Phase 2 -> `fenced_reset_rule_a`; handover marks `held_handover_unsent` in Phase 2 AND rotates `current_session_id` + filters `transcript_events` by `owner_lineage_id` across EVERY reader including `session-transcript-archive-reader.ts` (0 promoted or staged old-owner bytes readable by replacement across cold restart).
  - **Cross-agent redirect attempt:** Refused and stays `held_unproved` (never split across two agent DBs). (🍃 + 🩸 + 🌻 + 🌫 + 🌊 + DZ1–DZ5).
- **(f) `/reset` Rule A (running claim + failed owed delegate + already-queued unadopted notice) & work-notice isolation & genuine handover:** Rule A scrubs all three delegate copies and keeps `obligation_state = 'held_reset_released'` visible in `/continuations` (excluded from pruning); `work` `retry-exhausted` is never scrubbed by delegate Rule A; handover (including same-occurrence actor handover and repeated handovers!) fences new occupant before exposure while keeping recoverable payload for authenticated old owner (🍃 1 + DZ1).
- **(g) Legacy unproved row & unexpected third-incarnation crash:** legacy row lacking `ownerLineageId` is held (`held_unproved`, payload intact, never auto-bound to today's occupant, never `failed_receipt`).
- **(h) Row 2b compensation & forward-only repair (`refused`, `uncertain`, post-confirm CAS failure):** refused `persistChainState`/`confirmAccepted` compensates persisted plan (`dispatched = 0`, no `succeeded` handoff); `"confirmed"`/`"uncertain"` converges forward-only by `childRunId` without requeuing a running child (C11 F3 + 🌊 3 + DZ1).
- **(i) Schema upgrade & catalog gates:** populated **paired (state + agent)** synthetic **deployed state v39 / fork agent v42 (`f9fcd3a5`) -> current** upgrade **generated by running a real `f9fcd3a5` gateway writer** (never hand-shaped JSON!), containing both a provable pre-lineage obligation with valid `recipientAuthority` (auto-rebinds and delivers once after restart) AND a real `f9fcd3a5`-written Row 2 `running` unadmitted claim with `owner_lineage_id = NULL` (clean-restart holds as `held_unproved`, NEVER dispatched under current occupant), PLUS ambiguous/undeployed v42 store refusal control (refused before writes) + `pnpm db:postgres:check` (Vitest + generated outputs + `test/scripts/sqlite-schema-catalog-equivalence.test.ts`) (🍃 2 + DZ1/DZ2).
- **(j) Multi-hop convergent payload transfer (`A -> B -> C`, failed rewrite, post-rewrite crash, restart):** idempotent convergence to current holder, zero-holder last unlink, foreign-owner refusal (C11 F5 + DZ1).

---

## 10. Follow-Up Issue Text: Automatic Forward Recovery of Uncertain Turn Execution and Egress (Post-GATES)

> **Title:** `continuation: automatic forward recovery of uncertain turn execution and channel egress for idempotent providers/transports`
> **Owner:** TBD (post-GATES follow-up; explicitly out of scope for the GATES release per the 5-reviewer Round 6 scope ruling)
> **Context:** For GATES, `docs/design/continuation-lineage-settlement.md` delivers exact-once durable prompt adoption (`agent_delivery_adoptions` + `agent_staged_delivery_inputs` in `openclaw-agent.sqlite`), automatic same-owner carry when `dispatch_state = 'not_sent'`, and a durable, OPEN, owner-inspectable `agent_interrupted_obligations` record per batched entry whenever dispatch, turn progress, tool execution, or channel egress is unproven (`dispatch_state = 'uncertain'`). Most current providers (OpenAI/Codex/Anthropic) lack request-level idempotency keys, and channel transports (e.g. Discord `nonce` + `enforce_nonce`) have short dedup windows, so automatic blind resume/resend is unsafe without downstream reconciliation.
> **Scope & Acceptance Criteria:**
> 1. **Per-turn execution ownership & provider idempotency:** For providers that support true request-level idempotency keys or server-side run-state lookup, automatically reconcile `dispatch_state = 'uncertain'` turns without re-running already-applied tool calls (`tool_use` with missing result remains fenced against double application).
> 2. **Per-egress transport reconciliation:** For channel adapters that support durable platform reconciliation or idempotent send keys within a verified validity window, reconcile unproven `egress` operations independently of model completion (without re-running a completed model turn or falling back to blind retry).
> 3. **Per-scope / per-target conflict matching:** Relax the GATES release rule (where ANY inherited `registered_unknown` operation blocks ALL replacement side effects) to allow non-conflicting side effects on provably disjoint `conflict_scope_key` targets once a verified scope classifier exists.
> 4. **Preserve GATES invariants:** Never reopen a canonical `agent_delivery_adoptions(entry_id)` row, never erase uncertain effects on retry, and fall back to `interrupted_open` whenever downstream proof is unavailable or past its dedup window.
