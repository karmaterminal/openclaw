# Continuation Same-Owner Lineage and Atomic Settlement

**Status:** Proposed — Revision 5 (Round 6 design-first gate; folds in 🍃, 🩸, 🌊, and Astra DZ1–DZ4 — **no Class A product code until approved; Class B fixture-only commit `3dec6e6729` / `08203105ed` APPROVED by DZ4**)
**Scope:** Resolves Class A recurring findings from Astra C9 (F1–F6), C10 (F1–F6), and C11 (F1, F2, F3, F5, F6) under the Round 4 Rule A and Round 5 Design Constraint.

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
-- Provides cross-process Phase-1 visibility (status='pending') AND exact shared-exclusion
-- proof of whether intent_id committed or was aborted by reconcileTransitionIntents.
CREATE TABLE IF NOT EXISTS session_transition_journal (
  intent_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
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

-- SOLE AUTHORITATIVE adoption receipt + send-state contract inside openclaw-agent.sqlite.
-- Enforces ONE canonical adoption per delivery identity: UNIQUE(entry_id) (PRIMARY KEY)
-- scoped to its owning agent store, with (turn_run_id, recipient_epoch, fencing_generation)
-- recorded as receipt attributes. Takeover reconciles the existing row, never inserts a second.
-- State-DB delivery_queue_entries.status='completed' is purely a projection of this table.
CREATE TABLE IF NOT EXISTS agent_delivery_adoptions (
  entry_id TEXT PRIMARY KEY,
  turn_run_id TEXT NOT NULL,
  fencing_generation INTEGER NOT NULL DEFAULT 1,
  agent_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  lifecycle_revision TEXT NOT NULL,
  recipient_epoch TEXT,
  transcript_event_seq INTEGER NOT NULL,
  dispatch_state TEXT NOT NULL CHECK (
    dispatch_state IN ('not_sent', 'uncertain', 'sent_completed', 'sent_failed', 'fenced_before_send')
  ),
  adopted_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_delivery_adoptions_recovery
  ON agent_delivery_adoptions (dispatch_state, agent_id, session_key);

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

- `continuation_records`:
  - `owner_lineage_id TEXT` (nullable only for pre-migration legacy rows; populated on all new creates/claims — **never** synthesized from today's occupant at upgrade)
  - `origin_authority_epoch INTEGER`
  - `origin_reset_generation INTEGER` (`reset_generation` when the election was created)
  - `claim_reset_generation INTEGER` (`reset_generation` when the delegate was **claimed** — kept distinct from `origin_reset_generation` so a queued election that legally survived `/reset` and is claimed *after* `/reset` gets the post-reset `claim_reset_generation` and is NOT revoked by Rule A!)
  - `obligation_state TEXT` (`'owed' | 'held_unproved' | 'held_handover' | 'held_reset_released' | 'settled' | 'refused'`).
  - **Invariant:** `obligation_state` is **THE authoritative discriminator** for held vs terminal visibility AND pruning (`custody-store.worker.ts:527-535` MUST exclude all `obligation_state IN ('held_reset_released', 'held_unproved', 'held_handover')` rows from terminal pruning, regardless of whether `status` is `'running'` or `'failed'`).
- `delivery_queue_entries` (typed envelope in `src/infra/session-delivery-queue-codec.ts`):
  - `expectedOwnerLineage?: { ownerLineageId: string; sessionId: string; lifecycleRevision: string; authorityEpoch: number; resetGeneration: number }`
  - `deliveryHoldReason?: 'reset_hold' | 'lineage_unproved' | 'handover_held' | 'transition_in_flight'` (row remains `status = 'pending'`, recoverable; `lineage_unproved` and `handover_held` **never expire into payload loss**).

### 2.3 Cross-DB Head Transition Protocol (Durable Intent Fence + `session_transition_journal` + Exclusive Recovery)

Every head- or authority-mutating writer installs Phase 1 **at the pre-commit owner** (e.g. `session-reset-service.ts:981-999` BEFORE the lifecycle commit, NOT in post-commit `session-init-reset-cleanup.ts:15-22,40`):

1. **Phase 1 — Advance `session_transition_journal` (`status = 'pending'`) in `openclaw-agent.sqlite` FIRST (`BEGIN IMMEDIATE`), then write the mirror intent into `openclaw-state.sqlite`'s `session_owner_transition_intents`:**
   - **Agent-DB-first revocation fence:** Every revoking/transitioning writer (`/reset`, handover, compaction, delete) writes `(intent_id, agent_id, session_key, 'pending', NULL, NULL, NULL, now)` into `openclaw-agent.sqlite`'s `session_transition_journal` **FIRST**, so no adopter in `openclaw-agent.sqlite` can ever append after a revoking writer starts (a state-only intent would be invisible to the agent-DB adoption transaction).
   - Then verify `session_owner_heads` matches `(from_owner_lineage_id, from_authority_epoch, from_session_id, from_lifecycle_revision)` and insert into `session_owner_transition_intents` (`openclaw-state.sqlite` `BEGIN IMMEDIATE`).
   - **Cross-process fence guarantee:** Both DBs visibly fence the session (`session_transition_journal.status = 'pending'` in agent DB AND `session_owner_transition_intents` in state DB) before `session_nodes` mutates. Every consumer in any process observes the fence and refuses cleanly.
2. **Phase 2 — Commit `openclaw-agent.sqlite` (`BEGIN IMMEDIATE`) with `session_transition_journal` exclusion (written INSIDE the agent mutation transaction, NOT in the caller's `onCommitted` observer at `compaction-successor.ts:243-269`):**
   - Inside `openclaw-agent.sqlite`'s `BEGIN IMMEDIATE` transaction, check `session_transition_journal` for `intent_id`: if `status = 'aborted'` (because `reconcileTransitionIntents` already aborted it), **fail atomically without mutating `session_nodes`**.
   - Otherwise, mutate/delete `session_nodes` / `session_recipient_authority` AND update/insert `(intent_id, agent_id, session_key, 'committed', actual_session_id, actual_lifecycle_revision, actual_recipient_epoch_uuid, now)` in `session_transition_journal` in the **same agent-DB transaction** (capturing the **actual** committed `lifecycleRevision` and surviving `delete`!).
3. **Phase 3 — Conditional finalization in `openclaw-state.sqlite` (`BEGIN IMMEDIATE`):**
   - Execute `DELETE FROM session_owner_transition_intents WHERE agent_id = ? AND session_key = ? AND intent_id = ? AND from_owner_lineage_id = ? AND from_authority_epoch = ?` (**conditional on exact `intent_id` AND predecessor**). If `changes === 0`, return idempotently without mutating `session_owner_heads`.
   - Insert the audit row into `session_owner_lineage_edges`.
   - If `transition_kind === 'delete'`: **delete** the `session_owner_heads` row (tombstoned in edges so a later recreate mints a fresh `owner_lineage_id`), cancel non-handed-off `continuation_records` belonging to `from_owner_lineage_id`, leave permanent `succeeded` `subagent_runs` handoffs immutable (children stopped at `subagent_runs`), and dead-letter pending queue entries for `from_owner_lineage_id`.
   - Else: insert `(to_owner_lineage_id, to_authority_epoch, actual_session_id, actual_lifecycle_revision, next_reset_generation)` into `session_owner_lineage_members` and update `session_owner_heads` (recording `agent_recipient_epoch = actual_recipient_epoch_uuid`).
   - If `transition_kind === 'reset_head'`: in the **same `BEGIN IMMEDIATE` transaction**, apply Rule A scrub **ONLY to records and queued `continuation-spawn-interrupted:` entries whose `owner_lineage_id === from_owner_lineage_id`** (NEVER scrubbing a prior owner's `handover_held` debt when a new occupant resets the same session key!).

**Automatic Crash Recovery (`reconcileTransitionIntents`, serialized via `openclaw-agent.sqlite` `BEGIN IMMEDIATE`, covering all 3 journal states including already-aborted intents):**
Runs at startup (`runContinuationCustodyBoot`) AND lazily when a consumer encounters `{ kind: "transition_in_flight" }` after the writer's lease expires:
1. Acquire `BEGIN IMMEDIATE` on `openclaw-agent.sqlite` (exclusive serialization with any paused Phase 2 writer) and read `session_transition_journal` by **exact `intent_id`**:
   - **Branch A — Row exists with `status = 'committed'`:** Phase 2 committed before crash -> release agent DB and execute **Phase 3 conditionally on `(intent_id, from_owner_lineage_id, from_authority_epoch)`** using the exact `(committed_session_id, committed_lifecycle_revision, committed_recipient_epoch)` from `session_transition_journal`. Routine proved compaction/rotation finishes **automatically with zero operator intervention**.
   - **Branch B — Row exists with `status = 'aborted'` (crash after prior recovery committed `'aborted'`, before deleting state intent):** Release agent DB and execute **ONLY the conditional state-DB cleanup** (`DELETE FROM session_owner_transition_intents WHERE agent_id = ? AND session_key = ? AND intent_id = ? AND from_owner_lineage_id = ? AND from_authority_epoch = ?`) — **never** infer or publish a successor!
   - **Branch C — No journal row exists OR row has `status = 'pending'` for `intent_id`:** Check BOTH `session_nodes.(current_session_id, lifecycle_revision)` AND `session_recipient_authority.epoch` against `(intent.from_session_id, intent.from_lifecycle_revision, expected_from_recipient_epoch)` **FIRST** (covering same-occurrence authority changes!):
     - **Unexpected third incarnation (session tuple OR bound recipient epoch no longer matches predecessor):** Takes precedence! Do NOT abort-and-clear back to the stale predecessor; keep obligations fenced as `held_unproved` (fail-closed; never synthesize an edge by key matching).
     - **Predecessor intact (both session tuple AND bound recipient epoch still match):** Inside this same `openclaw-agent.sqlite` `BEGIN IMMEDIATE` transaction, upsert `(intent_id, ..., 'aborted', NULL, NULL, NULL, now)` into `session_transition_journal` and commit! Any paused Phase 2 writer waking up later sees `'aborted'` and fails atomically. Only AFTER that abort commits, execute the conditional state-DB delete (`WHERE intent_id = ? AND from_owner_lineage_id = ? AND from_authority_epoch = ?`).

### 2.4 Summary of Lineage Writers

| Writer | Exact Pre-Commit Source Location | `transition_kind` | `preserves_same_owner` | Notes |
|---|---|---|---|---|
| Initial session bind (first use) | `custody-store.worker.ts` (verified against `session_nodes` + `session_recipient_authority`; no pre-existing head) | *(seed)* | — | Mints `owner_lineage_id` (UUIDv7), `authority_epoch = 1`, `reset_generation = 0`, binds `agent_recipient_epoch` UUID, inserts initial member row. |
| Compaction rotation | `acceptCompactionSuccessor` (`src/agents/embedded-agent-runner/compaction-successor.ts:196`) | `'compaction'` | `1` | 3-phase intent protocol across `cli-compaction.ts:526`, `compaction-runtime.ts:600`, `compact.queued-execution.ts:420`; Phase 2 records actual committed `lifecycleRevision` in `session_transition_journal`. |
| Restart recovery | `runContinuationCustodyBoot` (`src/auto-reply/continuation/custody-boot.ts`) | `'restart'` | `1` | Runs `reconcileTransitionIntents` first; confirms unchanged head (no-op); runs automatic provable legacy rebinding (§2.5); never manufactures edges from names. |
| Model / runtime swap | Model/runtime patches that do NOT mutate `session_nodes.(sessionId, lifecycleRevision)` are lineage no-ops; any future head-rotating swap MUST use the 3-phase `'runtime_swap'` intent protocol. | `'runtime_swap'` | `1` | Distinguishes unchanged head from proved successor. |
| `/reset` and `/new` | **Pre-commit owner:** `session-reset-service.ts:981-999` (NOT post-commit `session-init-reset-cleanup.ts:15-22,40`), finalizing via `retireReplacedHeadContinuations` (`session-reset.ts:196`) | `'reset_head'` | `1` *(queued/admitted)* / `reset_generation + 1` *(revokes unadmitted claims of `from_owner_lineage_id`)* | Phase 3 atomically scrubs unadmitted delegate claims, failed owed delegates, AND queued unadopted delegate interrupted notices scoped to `from_owner_lineage_id` only. |
| Authority handover / owner reassignment / member removal / visibility narrowing | `session-accessor.sqlite-owner.ts:142-186`, `session-sharing-store.native.ts:303-305`, `session-accessor.sqlite-entry-mutation.ts:118-135`, `session-recipient-authority*.ts` | `'handover'` | `0` | 3-phase intent protocol; mints **new** `owner_lineage_id` & increments `authority_epoch` + binds new `agent_recipient_epoch` UUID (even when `(sessionId, lifecycleRevision)` stays unchanged!). |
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
   - **`match_current` or `match_successor`:** Insert into `delivery_queue_entries` (insert-if-absent by deterministic `idempotencyKey`) stamped with `head`'s current `expectedOwnerLineage`; patch `continuation_records`: `terminal_notice_pending = NULL`, `obligation_state = 'settled'`, `revision = revision + 1`.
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
     - `match_current` / `match_successor` -> clears `deliveryHoldReason` and enqueues a **wake handle (`entryId`, `expectedAgentHead = { sessionId, lifecycleRevision, agentRecipientEpoch }`)** — NOT an unfenced raw payload — into the continuing head's turn queue.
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
     4. **Append user turn to `transcript_events`** (carrying `__openclaw.sessionDeliveryAckIds = [entryId]`, `turnRunId`, and the full runnable prompt input) -> yields `transcript_event_seq`.
     5. **Insert canonical receipt (`UNIQUE(entry_id)` PRIMARY KEY, with `turn_run_id`, `recipient_epoch`, `fencing_generation` as receipt attributes):** `INSERT INTO agent_delivery_adoptions(entry_id, turn_run_id, fencing_generation, agent_id, session_key, session_id, lifecycle_revision, recipient_epoch, transcript_event_seq, dispatch_state, adopted_at, updated_at) VALUES (..., 'not_sent', now, now)`. If `entry_id` already exists -> `SQLITE_CONSTRAINT_PRIMARYKEY` rolls back atomically (**one canonical adoption per delivery identity, ever!**).
     6. **COMMIT.**
4. **Idempotent State-DB Projection (`settleAdoptedDeliveryInStateDatabase`):**
   - After `commitDeliveryAdoptionInAgentDatabase` commits (and idempotently on restart/sweep from `agent_delivery_adoptions` alone), `openclaw-state.sqlite` mirrors the receipt into `delivery_adoption_receipts` and sets `delivery_queue_entries.status = 'completed'`. Nothing else moves `delivery_queue_entries` to completed.
5. **External Dispatch Outside Txn, Channel Egress Idempotency Key, and Concrete `uncertain` Recovery Protocol:**
   - External provider HTTP dispatch ALWAYS runs **outside** the SQLite write transaction, tied to the original persisted turn (`turn_run_id`, `transcript_event_seq`).
   - **Pre-send atomic transition (in `openclaw-agent.sqlite` `BEGIN IMMEDIATE`, immediately BEFORE initiating provider HTTP send):**
     - Re-verify `session_nodes`, `session_recipient_authority`, and `NOT EXISTS session_transition_journal(status = 'pending')`:
       - If a `/reset` or handover landed **after** adoption and **before** HTTP send: mark `dispatch_state = 'fenced_before_send'`, **quarantine/remove the unsent `transcript_events` row** so zero old-owner bytes remain visible in the session transcript, and abort before HTTP send.
       - Otherwise: CAS `UPDATE agent_delivery_adoptions SET dispatch_state = 'uncertain', fencing_generation = fencing_generation + 1, updated_at = ? WHERE entry_id = ? AND turn_run_id = ? AND dispatch_state = 'not_sent'` (`changes === 1` proves exclusive send ownership!).
   - **Channel egress idempotency key:** Any outbound channel egress emitted by the turn (e.g., Discord/Slack/Telegram post) MUST carry its own deterministic egress idempotency key derived from `(entry_id, turn_run_id, segment_index)` so an `uncertain` turn resume never posts a duplicate user-visible message.
   - **Concrete Send-State Recovery Protocol (boot & recovery scan `agent_delivery_adoptions WHERE dispatch_state IN ('not_sent', 'uncertain')`, independent of `delivery_queue_entries`!):**
     - **Guarantee:** Exact-once **durable prompt adoption** (`agent_delivery_adoptions` + `transcript_events` in ONE `openclaw-agent.sqlite` `BEGIN IMMEDIATE` transaction). No claim of once-only provider execution without downstream dedup.
     - **`dispatch_state = 'not_sent'`:** HTTP send definitely never started. Recovery verifies current head/authority, ensures state projection `delivery_queue_entries.status = 'completed'` (0 duplicate user input), CASes `'not_sent' -> 'uncertain'` (`fencing_generation + 1`), and **drives the original persisted user turn** from `transcript_events(transcript_event_seq)`.
     - **`dispatch_state = 'uncertain'`:** First check if an assistant reply for `turn_run_id` already exists in `transcript_events`: if yes -> finalize `dispatch_state = 'sent_completed'` (0 resend!). If no -> recover the **same persisted turn** using its original `turn_run_id` + downstream provider idempotency key where supported (and deterministic channel egress idempotency key), OR if downstream provider has no idempotent dedup, record an explicit visible interrupted-turn outcome — **never** blindly resending without dedup and **never** reopening `delivery_queue_entries`.
     - **`dispatch_state IN ('sent_completed', 'sent_failed', 'fenced_before_send')`:** Terminal no-op.
     - **Non-transcript (`adoptedWithoutReceipt`) paths:** Explicitly narrowed **at-most-once** guarantee (pre-send receipt recorded visibly; never labelled a confirmed send on pre-send crash).

**Complete Schedule Walkthrough (All 🩸 / 🌊 / DZ4 Schedules):**

| Schedule | Outcome under Single-Agent-DB Consumption Protocol |
|---|---|
| `prepare(T)` -> cross-process Phase 1 (`/reset` or handover) -> `T` attempts consumption | Phase 1 wrote `session_transition_journal(status = 'pending')` in `openclaw-agent.sqlite`; `commitDeliveryAdoptionInAgentDatabase` checks `status = 'pending'` inside its ONE `BEGIN IMMEDIATE` and **refuses (0 stale bytes persisted, 0 send)**. |
| Slow-but-LIVE adopter `T` pauses -> `U` adopts `entryId` -> `T` resumes under unchanged head | `U` committed `agent_delivery_adoptions(entry_id PRIMARY KEY)` in `openclaw-agent.sqlite`; `T`'s `INSERT` fails atomically with `SQLITE_CONSTRAINT_PRIMARYKEY` -> **0 duplicate user turn, 0 duplicate adoption**. |
| `T` commits adoption (`not_sent`) -> cross-process Phase 1 (`/reset` or handover) -> `T` reaches pre-send | Pre-send `openclaw-agent.sqlite` `BEGIN IMMEDIATE` sees `status = 'pending'` / changed head -> marks `fenced_before_send`, **quarantines/removes unsent `transcript_events` row** (0 old-owner bytes visible across restart), aborts before HTTP send; queue custody stays recoverable (`handover_held` / Rule-A scrubbed). |
| Crash AFTER `commitDeliveryAdoptionInAgentDatabase` commits (`not_sent`), BEFORE state-DB marks `completed` and BEFORE HTTP send | Boot discovers `agent_delivery_adoptions(dispatch_state = 'not_sent')` even with `delivery_queue_entries` still `pending` -> settles `delivery_queue_entries = 'completed'` idempotently AND resumes the **original persisted turn** once (0 duplicate input, 0 stranded promise). |
| Crash AFTER state-DB marks `completed`, BEFORE HTTP send (`dispatch_state = 'not_sent'`) | Boot discovers `agent_delivery_adoptions(dispatch_state = 'not_sent')` **even when no pending queue row remains** -> resumes original persisted turn once. |
| Crash AFTER pre-send CAS (`dispatch_state = 'uncertain'`), BEFORE assistant reply | Queue stays `completed`; boot finds `dispatch_state = 'uncertain'` -> resumes original turn idempotently / surfaces visible uncertain outcome; **never reopens `delivery_queue_entries`**. |
| `T` commits pre-send `'uncertain'`, pauses -> cross-process `B` does `/reset` or handover -> `T` resumes HTTP | Pre-socket `AbortSignal` / authority check aborts before socket write; if already on the wire, Stop-on-Access-Loss fences the reply at transcript commit (0 bytes written to new occupant). |
| Unavailable / pruned transcript | NEVER treated as proof a turn did not execute -> fails closed (`held_unproved`). |

---

## 6. Failure-Mode Handling (All Required Cases + C11 F3/F5/F6)

### 6.1 Failed/Unproved Link & Authenticated Old-Owner Recovery (C11 F1, C11 F6)
- Never dead-letter to a payload-less `failed_receipt` and never silently drop.
- Unproved and handover-held obligations stay recoverable (`obligation_state IN ('held_unproved', 'held_handover')`, `deliveryHoldReason IN ('lineage_unproved', 'handover_held')`) with payloads intact and **no expiry into payload loss**.
- `/continuations` lists both record-backed AND queue-only held obligations (non-content metadata only, omitting completed/adopted rows).
- **Authenticated recovery disposition:** Today's `/continuations reconcile <id>` (`commands-continuations.ts:199-222`) cancels quarantined brackets. For `held_handover` / `held_unproved` obligations, add explicit authenticated disposition (`release` / `cancel`): releasing or redelivering to the original owner requires verifying the caller's authenticated principal matches the obligation's original `owner_lineage_id` / operator grant, with idempotent retry — never exposing or releasing the old owner's payload to the new occupant.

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
| 13 | **Terminal `cancelled` / `cancel_requested` / settled `failed`** | `status IN ('cancelled','failed')` AND `terminal_notice_pending IS NULL` AND **`(obligation_state IS NULL OR obligation_state NOT IN ('held_reset_released','held_unproved','held_handover'))`** (or `cancel_requested_at IS NOT NULL` fencing terminalization) | Terminal no-op | Terminal no-op | Terminal no-op | Terminal no-op | Not listed as live/held; eligible for normal pruning (**all `held_*` excluded!**) |
| 14 | **`delivery_queue_entries`: `pending` / `completed` tombstone / `failed` receipt (settled against `openclaw-agent.sqlite`'s `agent_delivery_adoptions`)** | `delivery_queue_entries.status` + `deliveryHoldReason` + authoritative `agent_delivery_adoptions` (`dispatch_state`) | `pending`: `match_current`/`match_successor` -> wake handle -> ONE `openclaw-agent.sqlite` `BEGIN IMMEDIATE` (`commitDeliveryAdoptionInAgentDatabase`: checks `session_transition_journal`, `session_nodes`, `session_recipient_authority`, `entry_id PRIMARY KEY`, appends `transcript_events`, writes `agent_delivery_adoptions(dispatch_state='not_sent')`) -> state DB settles `completed` against that receipt. Pre-send CAS `'not_sent' -> 'uncertain'` (`fencing_generation + 1`); boot recovers `'not_sent'` / `'uncertain'` by resuming the original persisted turn (never reopening `delivery_queue_entries`). `transition_in_flight` -> defers; `unproved` -> `pending` + `lineage_unproved` (**never expires into payload loss**). | `reset_hold` expires after `CONTINUATION_RESET_HOLD_MAX_MS`; Rule A unadmitted delegate notice of `from_owner_lineage_id` scrubbed immediately at `/reset` Phase 3; pre-send fence quarantines/removes unsent `transcript_events` row if transition landed after adoption & before send. | `pending` + `handover_held` (**never expires into payload loss**; refused **before exposure** to new occupant; recoverable by authenticated old owner). | `pending` of `from_owner_lineage_id` dead-lettered (`session deleted`); tombstones/receipts preserved for dedup. | Held queue-only rows listed in `/continuations` (non-content); `completed` rows never listed as suppressed. |

---

## 8. Call-Site Inventory (Complete Cutover, Source-Verified)

*(Note: `openclaw-modeb-reds` is not indexed in the local GitNexus server — indexed `openclaw` repos predate Round 2–5 symbols — so every call site below was verified via repository-wide ripgrep and direct source reads.)*

### 8.1 Schema, Upgrade Catalog & State DB (`openclaw-state.sqlite`)
1. `src/state/openclaw-state-schema.sql` & `scripts/lib/sqlite-schema-inputs.mts` (`:66-85, :160-184`) — Add `session_owner_heads`, `session_owner_lineage_members`, `session_owner_transition_intents`, `session_owner_lineage_edges`, `delivery_adoption_receipts`, `continuation_payload_transfers`, `continuation_records` columns + §2.5 state-v42 additive fork era, collision discriminator, `withLegacyContinuationLineage` reverse transform, `state-before-continuation-lineage` catalog era, and `phase -> obligation_state` backfill.
2. `src/auto-reply/continuation/custody/session-owner-lineage.kernel.ts` *(new focused kernel module)* — `ensureSessionOwnerHeadInDatabase`, `beginSessionOwnerTransitionIntentInDatabase`, `finalizeSessionOwnerTransitionInDatabase`, `abortSessionOwnerTransitionIntentInDatabase`, `resolveSameOwnerHeadInDatabase` (O(1) membership + `transition_in_flight` fence + explicit `ResolutionScope`).
3. `src/auto-reply/continuation/custody/custody-record-codec.ts` — Encode/decode `ownerLineageId`, `originAuthorityEpoch`, `originResetGeneration`, `obligationState`.
4. `src/auto-reply/continuation/custody/custody-store.types.ts` & `custody-store.worker-contract.ts` — Add transition-intent, lineage, and pre-exposure adoption commands; remove cross-DB `assertBeforeCommit`.
5. `src/auto-reply/continuation/custody/custody-store.worker-handoffs.ts` (`:58`) — Update `settleContinuationNoticeInDatabase` with scoped `resolveSameOwnerHeadInDatabase` inside `BEGIN IMMEDIATE`.
6. `src/auto-reply/continuation/custody/custody-store.worker.ts` (`:527-535` pruning + commands) — Exclude all `obligation_state IN ('held_reset_released','held_unproved','held_handover')` from terminal pruning; wire transition-intent, Rule A scrub (incl. queued delegate notices), adoption receipts, and convergent `continuation_payload_transfers`.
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
19. `src/gateway/server-restart-sentinel-delivery.ts` (`:264-375`), `continuation-wake.ts` (`:237`), `session-system-events.ts` (`:166-196`), `session-system-event-adoption.ts` (`:85-141`), `managed-delivery-turn-lifecycle.ts` (`:59-70`) — Retire unconditional stale-refusal dead-lettering for held debts; wake by `entryId` handle; enforce pre-exposure `adoptDeliveryEntryForTurnInDatabase` before injecting payload bytes into the prompt; preserve/lookup adoption receipts across compaction.
20. `src/auto-reply/reply/commands-continuations.ts` (`:65-135, :199-222`) — List held record-backed AND queue-only obligations exclusively via `obligation_state` / `deliveryHoldReason` (never showing completed rows as suppressed, never leaking content); add authenticated old-owner release/disposition distinct from bracket-quarantine cancel.

---

## 9. Planned Verification Matrix (Post-Approval)

Once approved, implementation will ship with RED->GREEN tests + `--revert-proof` for every invariant:
- **(a) Compaction rotation (1 hop and >64 hops, e.g. 70 compactions):** unadopted interrupted notice (record-backed AND queue-entry) + child return deliver **exact once** to continuing head via O(1) `session_owner_lineage_members` (C11 F1 + 🩸 C).
- **(b) Restart & runtime swap:** clean restart (incl. Row 2 attempt recovery) and runtime swap deliver once; distinct tests for sparse->known and known `r1`->different known `r2` without proved edge (refusal) vs with proved edge (delivery) (C9 F6).
- **(c) Multi-branch tree fanout & lost child:** per-recipient authority for parent/sibling/grandchild (incl. silent direct return); one lost child records outcome only; **1 adopted outcome per surviving authorized recipient**, 0 to replacement owners, including second replay after restart.
- **(d) Cross-DB transition-intent fence, interposed settlement, already-aborted intent recovery, and reconcile vs paused Phase 2 writer:** interpose settlement between Phase 1 (`session_owner_transition_intents` written in `openclaw-state.sqlite`) and Phase 2/3 (`openclaw-agent.sqlite` commit / finalize) -> settlement is fenced (`transition_in_flight`), never certifies old head; simulated crash between Phase 2 and Phase 3 auto-recovers via `reconcileTransitionIntents` and settles once to new head; **reconcile racing a resumed paused Phase 2 writer** (both orders via `session_transition_journal`: reconcile commits `'aborted'` -> resumed writer's Phase 2 is atomically rejected by `openclaw-agent.sqlite`; crash AFTER `'aborted'` before deleting state intent -> next recovery finishes conditional state cleanup without publishing a successor; writer commits Phase 2 first -> reconcile finalizes Phase 3 conditionally on `(intent_id, from_owner_lineage_id, from_authority_epoch)` and writer's late Phase 3 sees `changes === 0` and no-ops) (C11 F2 + 🩸 A + 🌊 1 + DZ1–DZ3).
- **(e) Decisive independent-process single-agent-DB adoption fixtures, send-state contract, and channel egress dedup (two independent OS processes sharing the same disposable stores!):**
  - **Two independent processes racing lease takeover (`fencing_generation = 1` vs `2`) and transcript append on the same `entry_id`:** Process B takes over the lease (`fencing_generation = 2`) and commits `agent_delivery_adoptions(entry_id PRIMARY KEY)`; slow-but-LIVE Process A (`fencing_generation = 1`) fails atomically at the first-statement lease CAS AND is blocked by `UNIQUE(entry_id)` (0 duplicate user turn, 1 canonical adoption row).
  - **Interposed `prepare(T)` -> cross-process revoking writer writes `session_transition_journal(status='pending')` in `openclaw-agent.sqlite` first -> `T` attempts commit:** Blocked inside ONE agent-DB `BEGIN IMMEDIATE` (0 stale bytes persisted or sent).
  - **Crash after `openclaw-agent.sqlite` commit / before `openclaw-state.sqlite` settle (including 🌻's `gen N commits -> state settle crashes -> gen N+1 attempts adopt`):** `gen N+1` reconciles the existing `agent_delivery_adoptions(entry_id)` row (never inserts a second row!), `delivery_queue_entries` projects to `completed`, and there is **exact 1 receipt and 1 transcript append** while the original persisted turn executes once (0 duplicate input, 0 stranded promise).
  - **Crash after provider dispatch / before recording its outcome (`dispatch_state = 'uncertain'`):** Reconciled via concrete `uncertain` protocol (checks transcript for assistant reply -> `sent_completed`, else resumes original turn with provider/channel-egress idempotency key or surfaces visible interrupted outcome; never blindly resends, never reopens `delivery_queue_entries`).
  - **Phase 1 landing after adoption (`not_sent`) and before pre-send:** Pre-send agent-DB check marks `fenced_before_send`, quarantines/removes unsent `transcript_events` row (0 old-owner bytes visible across restart), preserves recoverable queue custody (`handover_held` / Rule-A scrubbed).
  - **Cross-agent redirect attempt:** Refused and stays `held_unproved` (never split across two agent DBs). (🍃 + 🩸 + 🌻 + 🌊 + DZ1–DZ4).
- **(f) `/reset` Rule A (running claim + failed owed delegate + already-queued unadopted notice) & work-notice isolation & genuine handover:** Rule A scrubs all three delegate copies and keeps `obligation_state = 'held_reset_released'` visible in `/continuations` (excluded from pruning); `work` `retry-exhausted` is never scrubbed by delegate Rule A; handover (including same-occurrence actor handover and repeated handovers!) fences new occupant before exposure while keeping recoverable payload for authenticated old owner (🍃 1 + DZ1).
- **(g) Legacy unproved row & unexpected third-incarnation crash:** legacy row lacking `ownerLineageId` is held (`held_unproved`, payload intact, never auto-bound to today's occupant, never `failed_receipt`).
- **(h) Row 2b compensation & forward-only repair (`refused`, `uncertain`, post-confirm CAS failure):** refused `persistChainState`/`confirmAccepted` compensates persisted plan (`dispatched = 0`, no `succeeded` handoff); `"confirmed"`/`"uncertain"` converges forward-only by `childRunId` without requeuing a running child (C11 F3 + 🌊 3 + DZ1).
- **(i) Schema upgrade & catalog gates:** populated **paired (state + agent)** synthetic **deployed state v39 / fork agent v42 (`f9fcd3a5`) -> current** upgrade **generated by running a real `f9fcd3a5` gateway writer** (never hand-shaped JSON!), containing both a provable pre-lineage obligation with valid `recipientAuthority` (auto-rebinds and delivers once after restart) AND a real `f9fcd3a5`-written Row 2 `running` unadmitted claim with `owner_lineage_id = NULL` (clean-restart holds as `held_unproved`, NEVER dispatched under current occupant), PLUS ambiguous/undeployed v42 store refusal control (refused before writes) + `pnpm db:postgres:check` (Vitest + generated outputs + `test/scripts/sqlite-schema-catalog-equivalence.test.ts`) (🍃 2 + DZ1/DZ2).
- **(j) Multi-hop convergent payload transfer (`A -> B -> C`, failed rewrite, post-rewrite crash, restart):** idempotent convergence to current holder, zero-holder last unlink, foreign-owner refusal (C11 F5 + DZ1).
