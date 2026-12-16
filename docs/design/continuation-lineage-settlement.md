# Continuation Same-Owner Lineage and Atomic Settlement

**Status:** Proposed — Revision 2 (Round 6 design-first gate; folds in 🍃, 🩸, 🌊, and Astra DZ1 — **no product code changes until approved**)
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

### 2.1 Tables (`src/state/openclaw-state-schema.sql`)

```sql
-- Authoritative current head projection inside openclaw-state.sqlite.
CREATE TABLE IF NOT EXISTS session_owner_heads (
  agent_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  owner_lineage_id TEXT NOT NULL,
  current_session_id TEXT NOT NULL,
  current_lifecycle_revision TEXT NOT NULL,
  authority_epoch INTEGER NOT NULL DEFAULT 1,
  reset_generation INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, session_key)
);

-- O(1) materialized lineage membership table (zero hop cap: works identically at
-- hop 1, hop 65, or hop 10,000 without chain traversal or operator rescue).
-- PK includes (owner_lineage_id, authority_epoch) so an actor handover that leaves
-- (session_id, lifecycle_revision) unchanged never collides with or aliases the old owner.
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
CREATE TABLE IF NOT EXISTS session_owner_transition_intents (
  agent_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  from_owner_lineage_id TEXT NOT NULL,
  from_authority_epoch INTEGER NOT NULL,
  from_session_id TEXT NOT NULL,
  from_lifecycle_revision TEXT NOT NULL,
  to_owner_lineage_id TEXT,
  to_authority_epoch INTEGER NOT NULL,
  to_session_id TEXT,
  to_lifecycle_revision TEXT,
  transition_kind TEXT NOT NULL CHECK (
    transition_kind IN ('compaction', 'restart', 'runtime_swap', 'reset_head', 'handover', 'delete')
  ),
  preserves_same_owner INTEGER NOT NULL CHECK (preserves_same_owner IN (0, 1)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, session_key)
);

-- Append-only durable transition audit log.
-- Uses edge_id PK + full-tuple unique index so repeated handovers that keep
-- (session_id, lifecycle_revision) never collide, and delete without a successor
-- stores NULL for to_* columns.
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

-- Durable pre-exposure adoption / idempotency receipts coupling prompt USE to
-- delivery_queue_entries across the adopt/ack crash window and across compactions.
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
-- target_record_id is NULL iff surviving holder count reached 0 (pending unlink).
CREATE TABLE IF NOT EXISTS continuation_payload_transfers (
  attachment_id TEXT PRIMARY KEY,
  owner_key TEXT NOT NULL,
  target_record_id TEXT,
  updated_at INTEGER NOT NULL
);
```

### 2.2 Columns on Existing Tables & `obligation_state` Discriminator

- `continuation_records`:
  - `owner_lineage_id TEXT` (nullable only for pre-migration legacy rows; populated on all new creates/claims — **never** synthesized from today's occupant at upgrade)
  - `origin_authority_epoch INTEGER`
  - `origin_reset_generation INTEGER`
  - `obligation_state TEXT` (`'owed' | 'held_unproved' | 'held_handover' | 'held_reset_released' | 'settled' | 'refused'`).
  - **Invariant:** `obligation_state` is **THE authoritative discriminator** for held vs terminal visibility AND pruning (`custody-store.worker.ts:527-535` MUST exclude all `obligation_state IN ('held_reset_released', 'held_unproved', 'held_handover')` rows from terminal pruning, regardless of whether `status` is `'running'` or `'failed'`).
- `delivery_queue_entries` (typed envelope in `src/infra/session-delivery-queue-codec.ts`):
  - `expectedOwnerLineage?: { ownerLineageId: string; sessionId: string; lifecycleRevision: string; authorityEpoch: number; resetGeneration: number }`
  - `deliveryHoldReason?: 'reset_hold' | 'lineage_unproved' | 'handover_held' | 'transition_in_flight'` (row remains `status = 'pending'`, recoverable; `lineage_unproved` and `handover_held` **never expire into payload loss**).

### 2.3 Cross-DB Head Transition Protocol (Durable Transition-Intent Fence + Automatic Recovery)

Because `session_nodes` and `session_recipient_authority` live in `openclaw-agent.sqlite` while `session_owner_heads` and obligations live in `openclaw-state.sqlite`, writing the agent DB before the state DB leaves a live window where `openclaw-state.sqlite` still certifies the OLD head as `match_current`. Every head- or authority-mutating writer therefore executes a **3-phase durable transition-intent protocol**:

1. **Phase 1 — Write durable transition-intent fence in `openclaw-state.sqlite` (`BEGIN IMMEDIATE`), BEFORE mutating `openclaw-agent.sqlite`:**
   - Verify `session_owner_heads` matches `(from_owner_lineage_id, from_authority_epoch, from_session_id, from_lifecycle_revision)` and no conflicting intent exists.
   - Insert into `session_owner_transition_intents` (with `intent_id`, `from_*`, `to_*`, `transition_kind`, `preserves_same_owner`).
   - **Fence guarantee:** While an intent exists for `(agent_id, session_key)`, `resolveSameOwnerHeadInDatabase` returns `{ kind: "transition_in_flight", intent }`. **Every consumer** (first-use seed, boot recovery, claim, spawn, notice settlement, queue replay, and pre-exposure prompt adoption) observes this fence and defers retryably — **zero consumers can certify the old head during the cross-DB gap**.
2. **Phase 2 — Commit `session_nodes` / `session_recipient_authority` in `openclaw-agent.sqlite`:**
   - Commit the successor tuple (`to_session_id`, `to_lifecycle_revision`, and/or bumped recipient-authority epoch) in `openclaw-agent.sqlite`, recording `transition_intent_id = intent_id` on the committed session metadata/journal so automatic recovery can prove *which* transition committed even if `(sessionId, lifecycleRevision)` did not change (e.g. actor handover!).
3. **Phase 3 — Finalize atomically in `openclaw-state.sqlite` (`BEGIN IMMEDIATE`):**
   - Delete `session_owner_transition_intents`.
   - Insert the audit row into `session_owner_lineage_edges`.
   - For non-delete transitions, insert `(to_owner_lineage_id, to_authority_epoch, to_session_id, to_lifecycle_revision, next_reset_generation)` into `session_owner_lineage_members` and update `session_owner_heads`.
   - For `/reset` (`reset_head`): in the **same `BEGIN IMMEDIATE` transaction**, scrub all unadmitted `running` delegate claims, all `failed` still-owed delegate notices (`obligation_state = 'held_reset_released'`), AND any already-queued unadopted `delivery_queue_entries` rows matching `continuation-spawn-interrupted:` for that session (Rule A).
   - For `delete`: in the **same `BEGIN IMMEDIATE` transaction**, terminalize non-handed-off `continuation_records` to `cancelled` (leaving permanent `succeeded` `subagent_runs` handoffs immutable; children are stopped/reconciled at `subagent_runs`) and dead-letter pending queue entries.
   - *(If Phase 2 fails without mutating `openclaw-agent.sqlite`, Phase 3 deletes the intent row and leaves `session_owner_heads` unchanged.)*

**Automatic Crash Recovery (`reconcileTransitionIntents`):**
Runs at startup (`runContinuationCustodyBoot`) AND lazily whenever any consumer encounters `{ kind: "transition_in_flight" }` after the writer is no longer active in-process:
1. Read `session_nodes` + `session_recipient_authority` in `openclaw-agent.sqlite` for `(agent_id, session_key)`.
2. Branch deterministically:
   - **Agent DB committed `transition_intent_id === intent.intent_id` (or matches `(to_session_id, to_lifecycle_revision)` + expected authority epoch):** Phase 2 committed before crash -> **automatically execute Phase 3** inside `BEGIN IMMEDIATE` in `openclaw-state.sqlite`. Routine proved compaction/rotation finishes **automatically with zero operator rescue**.
   - **Agent DB still matches `(from_session_id, from_lifecycle_revision)` and prior authority epoch without `intent.intent_id`:** Crashed before Phase 2 -> **automatically abort the intent** (delete intent row, keep old head).
   - **Agent DB matches neither (unexpected third incarnation):** Keep obligations fenced as `held_unproved` (fail-closed; never synthesize an edge by key matching).

### 2.4 Summary of Lineage Writers

| Writer | Exact Source Location | `transition_kind` | `preserves_same_owner` | Notes |
|---|---|---|---|---|
| Initial session bind (first use) | `custody-store.worker.ts` (under `session_owner_transition_intents` check; verified against `session_nodes` + `session_recipient_authority`) | *(seed)* | — | Mints `owner_lineage_id` (UUIDv7), `authority_epoch = 1`, `reset_generation = 0`, inserts initial member row. Never binds pre-existing legacy rows. |
| Compaction rotation | `acceptCompactionSuccessor` (`src/agents/embedded-agent-runner/compaction-successor.ts:196`) | `'compaction'` | `1` | Runs 3-phase intent protocol across all 3 callers (`cli-compaction.ts:526`, `compaction-runtime.ts:600`, `compact.queued-execution.ts:420`). |
| Restart recovery | `runContinuationCustodyBoot` (`src/auto-reply/continuation/custody-boot.ts`) | `'restart'` | `1` | Runs `reconcileTransitionIntents` first; confirms unchanged head against `session_nodes` (no-op); never manufactures a same-owner edge from a name. |
| Model / runtime swap | Verified model/runtime patch paths (`session-accessor.sqlite-entry-mutation.ts:118-135`): **if** head `(sessionId, lifecycleRevision)` does not change, it is a no-op on lineage; **if** a runtime swap rotates `(sessionId, lifecycleRevision)` for the same owner, it MUST go through the 3-phase `'runtime_swap'` intent protocol. | `'runtime_swap'` | `1` | Distinguishes unchanged head from proved successor; never manufactures edges. |
| `/reset` and `/new` | `session-reset-cleanup.ts:196-221` -> `retireReplacedHeadContinuations` (`session-reset.ts:196`), passing the committed successor `(toSessionId, toLifecycleRevision)` from the reset writer | `'reset_head'` | `1` *(queued/admitted)* / `reset_generation + 1` *(revokes unadmitted)* | Runs 3-phase intent protocol; Phase 3 atomically scrubs unadmitted delegate claims, failed owed delegate notices, AND already-queued unadopted delegate interrupted notices. |
| Authority handover / owner reassignment / member removal / visibility narrowing | `session-accessor.sqlite-owner.ts:142-186`, `session-sharing-store.native.ts:303-305`, `session-recipient-authority*.ts` | `'handover'` | `0` | Runs 3-phase intent protocol; mints **new** `owner_lineage_id` & increments `authority_epoch` (even when `(sessionId, lifecycleRevision)` stays unchanged!). Never flattens member removal or visibility narrowing into same-owner continuity. |
| Session delete | `session-accessor.sqlite-entry-store.ts:91` -> `cancelSessionContinuations` (`session-reset.ts:185`) | `'delete'` | `0` | Runs 3-phase intent protocol (`to_* = NULL`); Phase 3 cancels non-handed-off records and leaves permanent `succeeded` `subagent_runs` handoffs immutable while stopping children. |

### 2.5 Schema Version, Catalog Era, and Upgrade Contract

- **Deployed baseline vs review heads:** Named deployed commit `f9fcd3a5dd9c1c0eb6ad55c5b8e09fe62b0de306` is **state/global v39, agent v42**. Both current review heads are **state v42, agent v49** (neither branch tip proves a fleet deployment).
- **Destination version policy:** Additive fork era **within state v42** (do NOT pick a number by adding `+1` to either fleet value). Add a deterministic state-v42 collision discriminator (mirroring `resolveAgentSchema42Lineage`) that distinguishes:
  - deployed **state v39** preimage -> runs standard v39->v42 migrations + additive continuation-lineage migration;
  - fork **state v42 without continuation-lineage tables** -> runs additive continuation-lineage migration + backfill;
  - fork **state v42 with continuation-lineage tables** -> verified current;
  - **ambiguous or undeployed shapes** (e.g. partial lineage tables missing `obligation_state` or mismatched columns) -> **refuses cleanly** instead of silently mutating.
- **Catalog era & reverse transform (`scripts/lib/sqlite-schema-inputs.mts:66-85,160-184`):**
  - Define `withLegacyContinuationLineage` reverse transform and `state-before-continuation-lineage` full/runtime catalog era so all prior SQL hashes, fingerprints, and variants for already-loaded updaters remain bit-for-bit identical.
- **Upgrade backfill (`phase` -> `obligation_state`, idempotent, run before boot can dispatch):**
  ```sql
  UPDATE continuation_records
  SET obligation_state = CASE
    WHEN phase = 'Held after session reset: payload released' THEN 'held_reset_released'
    WHEN phase = 'Held: interrupted notice refused (requester replaced)' THEN 'held_unproved'
    WHEN terminal_notice_pending IS NOT NULL THEN 'owed'
    ELSE obligation_state
  END
  WHERE obligation_state IS NULL;
  ```
  - **Never mint historical authority from today's key:** Pre-lineage `continuation_records` and `delivery_queue_entries` retain `owner_lineage_id = NULL`. Unless independently proved via existing `recipientAuthority`, they resolve as `unproved` (`held_unproved`, payload intact, visible non-content hold) rather than binding to whichever owner occupies the session at upgrade.
- **Required post-approval upgrade verification:** Populated synthetic **v39 -> current** and **fork-v42 -> current** upgrade + restart + refusal-control tests, PLUS both Vitest and generated-output halves of `pnpm db:postgres:check`, including `test/scripts/sqlite-schema-catalog-equivalence.test.ts` with pinned predecessor hashes.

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
   - If `scope === "delegate_unadmitted_claim"` and `member.reset_generation !== head.reset_generation` -> `{ kind: "revoked_reset", head }` (Rule A applies **only** to `delegate_unadmitted_claim`, NEVER to `work_notice` or `admitted_return`!).
   - If `(expected.sessionId, expected.lifecycleRevision, expected.authorityEpoch) === (head.current_session_id, head.current_lifecycle_revision, head.authority_epoch)` -> `{ kind: "match_current", head }`.
   - Otherwise -> `{ kind: "match_successor", head }`.

---

## 5. Atomic Settlement and Pre-Exposure Prompt Adoption (`BEGIN IMMEDIATE`)

### 5.1 Record-Backed Notice Settlement (`settleContinuationNoticeInDatabase`)

Inside **one `BEGIN IMMEDIATE` transaction** in `openclaw-state.sqlite`:
1. Read `continuation_records` by `recordId`; enforce CAS `expectedRevision` and `terminal_notice_pending IS NOT NULL`.
2. Call `resolveSameOwnerHeadInDatabase(db, { agentId, sessionKey, expected, scope })` where `scope = record.kind === "delegate" ? "delegate_unadmitted_claim" : "work_notice"`.
3. Branch atomically:
   - **`transition_in_flight`:** Return `{ outcome: "deferred_transition_in_flight" }` without mutating; caller triggers `reconcileTransitionIntents` and retries.
   - **`match_current` or `match_successor`:** Insert into `delivery_queue_entries` (insert-if-absent by deterministic `idempotencyKey`) stamped with `head`'s current `expectedOwnerLineage`; patch `continuation_records`: `terminal_notice_pending = NULL`, `obligation_state = 'settled'`, `revision = revision + 1`.
   - **`revoked_reset` (ONLY when `scope === "delegate_unadmitted_claim"`):** Do NOT insert a queue row; patch `continuation_records` (preserving `status ∈ {'running', 'failed'}` so Row 3 covers both!): `phase = 'Held after session reset: payload released'`, `obligation_state = 'held_reset_released'`, `state_json = scrubResetClaimStateJson(state_json)`, `attachment_id = NULL`, `terminal_notice_pending = NULL`, `revision = revision + 1`, plus convergent `continuation_payload_transfers` row if co-holders exist (§6.7).
   - **`revoked_handover`:** Do NOT insert a queue row; keep `terminal_notice_pending` and payload intact; set `obligation_state = 'held_handover'`, `phase = 'Held: authority handed over'`.
   - **`unproved`:** Do NOT insert a queue row; keep `terminal_notice_pending` and payload intact; set `obligation_state = 'held_unproved'`, `phase = 'Held: owner lineage unproved'`.
   - **`revoked_deleted`:** Set `status = 'cancelled'`, `terminal_notice_pending = NULL`, `obligation_state = 'refused'`, scrub attachment.

### 5.2 Queue Replay, Pre-Exposure Adoption Fence, and Durable Adoption Receipts

Queue completion alone is **not** prompt adoption. Today `session-system-events.ts:166-196` reads `sessionDeliveryAckIds` from the *current session's* transcript, and `managed-delivery-turn-lifecycle.ts:59-70` / `session-system-event-adoption.ts:85-114` acknowledge *after* persistence. To couple prompt USE to the durable queue row and survive compaction + both crash orders:

1. **Replay wake (`deliverPendingSessionDelivery` in `server-restart-sentinel-delivery.ts` + `continuation-wake.ts:237`):**
   - Calls `prepareDeliveryReplayInDatabase(db, { entryId })` inside `BEGIN IMMEDIATE` in `openclaw-state.sqlite`:
     - `transition_in_flight` -> `deliveryHoldReason = 'transition_in_flight'`, returns `deferred_held` (triggers `reconcileTransitionIntents`).
     - `unproved` -> `deliveryHoldReason = 'lineage_unproved'` (keeps `status = 'pending'` & payload; **never** dead-letters to `failed_receipt`).
     - `revoked_handover` -> `deliveryHoldReason = 'handover_held'` (keeps `status = 'pending'` & payload for original owner).
     - `revoked_reset` (unadmitted delegate notice only) -> scrubs notice body to non-content reset-released receipt.
     - `revoked_deleted` -> dead-letters cleanly (`session deleted`).
     - `match_current` / `match_successor` -> clears `deliveryHoldReason` and enqueues a **wake handle (`entryId`)** — NOT an unfenced raw payload — into the continuing head's turn queue.
2. **Pre-Exposure Adoption Fence (`adoptDeliveryEntryForTurnInDatabase`, invoked inside prompt assembly BEFORE injecting payload bytes into the prompt or exposing them to the model/user):**
   - Executes inside **ONE `BEGIN IMMEDIATE` transaction in `openclaw-state.sqlite`** with `(entryId, turnRunId, turnOwnerLineageId, turnSessionId, turnLifecycleRevision, turnAuthorityEpoch)`:
     - **Idempotent receipt check (`delivery_adoption_receipts`, survives compaction because it is keyed by `entry_id` in `openclaw-state.sqlite`, NOT just the current session's transcript!):**
       - If a receipt exists for `entryId` with `adopted_by_run_id !== turnRunId`: mark `delivery_queue_entries.status = 'completed'` if still pending and return `{ outcome: "already_adopted" }` (**0 second exposure**, even after compaction!).
       - If a receipt exists for `entryId` with `adopted_by_run_id === turnRunId` (same-turn pre-dispatch retry): return `{ outcome: "adopted", payload }`.
     - **Lineage & head fence:** Calls `resolveSameOwnerHeadInDatabase(db, ...)` AND verifies the consuming turn's `(turnOwnerLineageId, turnSessionId, turnLifecycleRevision, turnAuthorityEpoch)` matches `head`:
       - On `transition_in_flight`, `revoked_reset`, `revoked_handover`, `revoked_deleted`, `unproved`, or head mismatch -> **REFUSE BEFORE PAYLOAD EXPOSURE** (`{ outcome: "refused_before_exposure" }`), apply hold/scrub atomically, return **0 bytes**.
     - **Atomic receipt + adoption state:** On `match_current` / `match_successor` matching this turn:
       - Insert `delivery_adoption_receipts(entry_id, ..., adopted_by_run_id = turnRunId, ...)`.
       - Transition `delivery_queue_entries` to `status = 'adopted'` (`ack-outstanding`, coupled to `turnRunId`); once the prompt turn persists its transcript entry (`session-system-event-adoption.ts:85-114` / `managed-delivery-turn-lifecycle.ts:59-70`), finalize `delivery_queue_entries.status = 'completed'`.

**Explicit Schedule & Both Crash Orders:**
- **Schedule `prepare(r1) -> /reset or handover -> turn attempts adopt(entryId)`:** `adoptDeliveryEntryForTurnInDatabase` hits `transition_in_flight` / `revoked_reset` / `revoked_handover` **before** returning payload bytes -> returns `refused_before_exposure` -> **0 bytes exposed** to the wrong occupant.
- **Crash Order A (crash AFTER `adoptDeliveryEntryForTurnInDatabase` commits, BEFORE `status = 'completed'` ack):**
  - If `turnRunId` persisted in the transcript (model/user saw payload, even if compaction later rotated the session!) -> `delivery_adoption_receipts` + `turnRunId` proves prior consumption -> finalize `status = 'completed'` with **0 duplicate replay** on the successor.
  - If `turnRunId` never started/persisted in the transcript -> recovery re-opens `delivery_queue_entries` to `pending` (deleting the unexecuted receipt inside `BEGIN IMMEDIATE` if lineage still holds) -> **0 loss**.
- **Crash Order B (crash BEFORE `adoptDeliveryEntryForTurnInDatabase` commits):** Neither receipt nor `adopted`/`completed` was written -> row stays `pending` and replays cleanly on restart -> **0 loss**.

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
3. Call `result.confirmAccepted()` (`subagent-spawn-contract.ts:153-161`):
   - **`"confirmed"`:** Commit `commitPendingDelegateSpawnAcceptance` (`status = 'succeeded'`, `handoff = { target: 'subagent_runs', childRunId }`) and `commitPlannedChainState`. If the final custody CAS fails after `"confirmed"`, **NEVER requeue or roll back a running child** — converge **forward-only** by exact `(recordId, spawnAttempt.childRunId)` against `subagent_runs` (Row 2b).
   - **`"refused"` (or `persistChainState` throws):** Run `result.rollbackAccepted()`, **compensate** the requester's persisted chain plan (`rollbackPlannedChainState` reverting the pre-hop chain count when `plannedChildRunId === childRunId` and `subagent_runs` has no admitted child), and transition the `running` record to `failed` / `requeued` (`dispatched = 0`, no `succeeded` handoff).
   - **`"uncertain"` (or crash between `persistChainState` and final custody commit):** **Never requeue a possibly running child.** Leave in **Row 2b** (`status = 'running'`, `handoff IS NULL`, `spawnAttempt.childRunId` set, `planPersisted = true`). Boot / next recovery inspects `subagent_runs` by exact `childRunId`:
     - Child **exists** -> forward-only repair to Row 6 (`status = 'succeeded'`, `handoff = subagent_runs`) with **0 duplicate spawn** and **0 double chain charge** (idempotent via `plannedChildRunId`).
     - Child **absent** -> compensate requester's persisted chain plan and settle once to Row 8 (`failed` + `delegate-spawn-interrupted`).

### 6.5 Multi-Hop Convergent Payload Transfer (C11 F5)
Inside the same `BEGIN IMMEDIATE` transaction that deletes or scrubs a `continuation_records` row referencing `attachment_id`:
1. Query surviving `continuation_records` rows referencing `attachment_id`:
   - **If `count > 0`:** Pick a currently surviving `nextRecordId` and execute `INSERT OR REPLACE INTO continuation_payload_transfers(attachment_id, owner_key, target_record_id, updated_at) VALUES (?, ?, nextRecordId, now)`. (Even if `A -> B -> C` happens before disk replay, `target_record_id` converges directly to the currently surviving holder `C` — no lost chain!)
   - **If `count === 0`:** Execute `INSERT OR REPLACE INTO continuation_payload_transfers(attachment_id, owner_key, target_record_id, updated_at) VALUES (?, ?, NULL, now)` (pending zero-holder unlink).
2. Post-commit (and on startup `reconcileContinuationCustodyPayloads`):
   - **When `target_record_id IS NOT NULL`:** Read payload file; if `parsed.ownerKey !== intent.owner_key` -> refuse (`foreign`); if `parsed.recordId === intent.target_record_id` -> **already converged (idempotent success!)**; else if `parsed.recordId` is no longer a live holder in `continuation_records` -> rewrite `recordId = intent.target_record_id`. Conditionally delete the intent row `WHERE attachment_id = ? AND updated_at = ?` (never clobbering a newer concurrent intent).
   - **When `target_record_id IS NULL`:** Re-check SQLite surviving count === 0; if `parsed.ownerKey === intent.owner_key`, unlink file (still refusing foreign `ownerKey`), then conditionally delete the intent row `WHERE attachment_id = ? AND updated_at = ?`.

---

## 7. Complete State and Transition Table

Every continuation record, fold cohort, subagent run, and delivery-queue state is placed below, including `"Held after session reset: payload released"`, restart while held, persisted-plan-without-admitted-child (`Row 2b`), and `openclaw#1615`. **`obligation_state` is THE authoritative discriminator** for held vs terminal visibility and pruning.

| # | Entity & State | Durable Representation | Same-Owner Swap (Compaction / Restart / Runtime Swap) | `/reset` or `/new` (Head Swap) | Genuine Authority Handover | Session `delete` | `/continuations` & Pruning |
|---|---|---|---|---|---|---|---|
| 1 | **Delegate / Work `queued`** | `continuation_records`: `status='queued'`, bound `owner_lineage_id` at creation | Survives; rebinds to continuing head via O(1) `match_successor` (any hop count) | Survives (`survivesHeadSwap=true`); queued elections kept | Held (`obligation_state='held_handover'`); not dispatched to new owner | `status='cancelled'`, payload released | Listed live; `cancel`: `cancelled` + release |
| 2 | **Delegate `running` (active unadmitted claim)** | `status='running'`, `handoff=NULL`, `obligation_state IS NULL`, payload intact | **In-process compaction / runtime swap:** active claimant continues if `match_successor`; stale claimant fenced before spawn & by CAS. **Clean Gateway restart (kills in-process claim):** `runContinuationCustodyBoot` / `delegate-dispatch` recovery checks `spawnAttempts` & `subagent_runs`: child admitted -> Row 6; no child & `match_current`/`match_successor` -> boundary-1 requeue (Row 1) or boundary-2/3 `failed` + `delegate-spawn-interrupted` (Row 8); ambiguous cold boundary -> **Row 5 (`openclaw#1615`)**. | **Rule A:** transitions to Row 3 (`obligation_state='held_reset_released'`), payload scrubbed atomically; claimant fenced before spawn | Transitions to `held_handover` (payload retained for original owner; claimant fenced before spawn) | `status='cancelled'`, payload released | Listed live; `cancel`: `cancelled` + release |
| 2b | **Delegate `running` — Plan Persisted, Acceptance Pending / Refused / `uncertain`** (C11 F3) | `status='running'`, `handoff=NULL`, `spawnAttempt.childRunId` set, `planPersisted=true`, requester `plannedChildRunId=childRunId` | `"confirmed"` -> Row 6 (CAS failure after confirm converges forward-only, never requeues). `"refused"` -> `rollbackAccepted()` + compensate persisted plan + `failed`/`requeued` (`dispatched=0`). `"uncertain"` or crash/restart -> boot checks `subagent_runs`: child present -> forward repair to Row 6 (0 double charge); child absent -> compensate plan + settle once to Row 8. | If child absent in `subagent_runs` -> compensate plan + Rule A scrub to Row 3; if child admitted -> forward repair to Row 6 (survives `/reset`) | If child absent -> compensate plan + `held_handover`; if child admitted -> Row 6 (return held under `handover_held`) | Compensate plan; stop child if present; `status='cancelled'` (if unadmitted) | Listed live/recovering; excluded from pruning |
| 3 | **Held after session reset: payload released** (Row 2 / Rule A — covers BOTH `running` claims AND Rule-A-scrubbed `failed` owed delegates) | `status IN ('running','failed')`, `handoff=NULL`, `terminal_notice_pending=NULL`, **`obligation_state='held_reset_released'`**, `phase='Held after session reset: payload released'`, `attachment_id=NULL`, `task='[released on session reset]'` | Stays in Row 3 (no spawn, no notice, payload remains absent; keyed on `obligation_state='held_reset_released'`, never drops into Row 13) | Idempotent no-op (remains Row 3) | Remains Row 3 (non-content custody only) | `status='cancelled'`, `obligation_state='refused'` | Listed as held via `obligation_state` (non-content); **excluded from pruning**; `cancel`: `cancelled` |
| 4 | **Restart while held** (Row 3 across Gateway restart, incl. upgraded pre-migration DB backfilled per §2.5) | Same durable row as Row 3 on reboot (`custody-boot.ts` keys exclusively on `obligation_state`) | **Stays held in Row 3**; boot recovery does NOT re-claim, re-spawn, or emit a notice; paused pre-crash claimant is dead/fenced | Idempotent no-op | Remains Row 3 | `status='cancelled'`, `obligation_state='refused'` | Listed as held via `obligation_state` (non-content); **excluded from pruning** |
| 5 | **Cold-crash held row (`openclaw#1615`)** | Ambiguous cold-crash row (separate hold predicate — can have a matching head, not merely `unproved` lineage) | **Owned by `openclaw#1615`, after GATES.** Preserves fail-closed invariant: never auto-dispatches or leaks payload; held recoverably (`obligation_state='held_unproved'` or `#1615` hold predicate) until `#1615` rules run. | **Owned by `openclaw#1615`, after GATES** (Rule A scrub if unadmitted `running` delegate claim) | **Owned by `openclaw#1615`, after GATES** (remains held, never delivered to new owner) | `status='cancelled'` | Listed as held via `obligation_state`; **excluded from pruning**; `cancel`/`reconcile` per `#1615` |
| 6 | **Delegate `succeeded` + `handoff = subagent_runs`** (admitted child — permanent handoff) | `status='succeeded'`, `handoff={target:'subagent_runs', childRunId}` | Survives; child return resolves each recipient's continuing head via O(1) `match_successor` and adopts once via `delivery_adoption_receipts` | Survives (admitted child keeps accounting & reconciles; never scrubbed by Rule A) | Child completes; return held (`handover_held`) for original owner | **Permanent handoff stays `succeeded`** (`custody-store.kernel.ts:219-235`); child is stopped/reconciled at `subagent_runs` without reopening source | Listed if child live; `cancel` stops child |
| 7a | **`post_compaction` staged / claimed (before handoff)** | `kind='post_compaction'`, `status IN ('queued','running')`, `handoff=NULL` | Follows `match_successor` to continuing head | `status='cancelled'` (`survivesHeadSwap=false` for post-compaction shards), payload released | Held (`held_handover`), not dispatched to new owner | `status='cancelled'`, payload released | Listed live; `cancel`: `cancelled` |
| 7b | **`post_compaction` `succeeded` + `handoff = session_delivery_queue`** | `kind='post_compaction'`, `status='succeeded'`, `handoff={target:'session_delivery_queue', entryId}` | Queue entry follows `match_successor` to continuing head | Sets `cancel_requested_at = now` if child unaccepted (fences drain; permanent handoff stays `succeeded`) | Held (`handover_held`), not spawned under new owner | Sets `cancel_requested_at = now`; queue entry dead-lettered | `cancel`: sets `cancel_requested_at` |
| 8a | **Failed delegate with owed notice** (`delegate-spawn-interrupted`) | `kind='delegate'`, `status='failed'`, `terminal_notice_pending='delegate-spawn-interrupted'`, `obligation_state='owed'` | Settles atomically (`BEGIN IMMEDIATE`) to continuing head once; if `transition_in_flight` -> defers; if `unproved` -> `held_unproved` (payload retained) | **Rule A:** scrubbed to **Row 3** (`status='failed'`, `terminal_notice_pending=NULL`, `obligation_state='held_reset_released'`) — stays visible in `/continuations`! | Kept recoverable: `obligation_state='held_handover'`, payload & `terminal_notice_pending` preserved | `status='cancelled'`, `terminal_notice_pending=NULL`, `obligation_state='refused'`, payload released | Listed as held when `obligation_state LIKE 'held_%'`; **excluded from pruning** |
| 8b | **Failed work with owed notice** (`retry-exhausted`) | `kind='work'`, `status='failed'`, `terminal_notice_pending='retry-exhausted'`, `obligation_state='owed'` | Settles atomically (`BEGIN IMMEDIATE`, `scope='work_notice'`) to continuing head once; if `unproved` -> `held_unproved` | **Not subject to delegate Rule A** — follows work-reset contract (retires/cancels work notice cleanly on head swap without invoking delegate task-placeholder scrub) | Kept recoverable: `obligation_state='held_handover'` | `status='cancelled'`, `terminal_notice_pending=NULL`, `obligation_state='refused'` | Listed as held when `held_*`; **excluded from pruning** |
| 9 | **Bracket-election quarantine** | `status='failed'`, `ended_at=MAX_SAFE_INTEGER`, `phase='Bracket election quarantined'` | Remains quarantined across swaps/restarts | Remains quarantined (excluded from Rule A & auto-cancel) | Remains quarantined | Remains quarantined unless explicit delete-cleanup | `reconcile`: `status='cancelled'`, `ended_at=now` |
| 10 | **`continuation_fold_cohorts`: `unpaid` / `paying` / `paid` / `held`** | `continuation_fold_cohorts.state IN ('unpaid','paying','paid','held')` | `unpaid`/`paying` continue payment against proved continuing head; `paid` terminal no-op; `held` (incl. R20/R21) remains held across cold restarts | `unpaid`/`paying`/`held` preserved (never erased or marked paid); `paid` no-op | `unpaid`/`paying` transition to `held` (no unauthorized payment to new occupant); `held` stays held; `paid` no-op | Cleaned on session delete | `held` listed in `/continuations` (non-content) |
| 11 | **Refused `subagent_runs` completion** | `subagent_runs`: `delivery.status='discarded'`, `suppressCompletionDelivery=true`, `completion!=NULL` | Remains held | Remains held | Remains held (no leak to new occupant) | Purged on session delete | Listed in `/continuations` (non-content) |
| 12a | **Work `running` (active wake turn)** | `kind='work'`, `status='running'` | Continues / recovers if `match_successor` | `status='cancelled'` (`survivesHeadSwap=false` for running work) | `status='cancelled'` / fenced | `status='cancelled'` | Listed live; `cancel`: `cancelled` |
| 12b | **Work `succeeded` (no handoff)** | `kind='work'`, `status='succeeded'`, `handoff=NULL` | Terminal no-op | Terminal no-op | Terminal no-op | Terminal no-op | Terminal; eligible for normal pruning |
| 13 | **Terminal `cancelled` / `cancel_requested` / settled `failed`** | `status IN ('cancelled','failed')` AND `terminal_notice_pending IS NULL` AND **`(obligation_state IS NULL OR obligation_state NOT IN ('held_reset_released','held_unproved','held_handover'))`** (or `cancel_requested_at IS NOT NULL` fencing terminalization) | Terminal no-op | Terminal no-op | Terminal no-op | Terminal no-op | Not listed as live/held; eligible for normal pruning (**all `held_*` excluded!**) |
| 14 | **`delivery_queue_entries`: `pending` / `adopted` (ack-outstanding) / `settlement_pending` / `completed` tombstone / `failed` receipt** | `delivery_queue_entries.status` + `deliveryHoldReason` + `delivery_adoption_receipts` | `pending`: `match_current`/`match_successor` -> wake handle -> pre-exposure `adoptDeliveryEntryForTurnInDatabase` -> `adopted` + receipt -> `completed` after transcript persistence; `transition_in_flight` -> defers & reconciles; `unproved` -> `pending` + `lineage_unproved` (**never expires into payload loss**). `adopted` / `settlement_pending`: recovers across both crash orders (§5.2). `completed` tombstone / `failed` receipt: terminal no-op. | `reset_hold` expires after `CONTINUATION_RESET_HOLD_MAX_MS`; Rule A unadmitted delegate notice scrubbed immediately at `/reset` Phase 3 into non-content receipt; in-flight wake refused **before exposure**. | `pending` + `handover_held` (**never expires into payload loss**; refused **before exposure** to new occupant; recoverable by authenticated old owner). | `pending` dead-lettered (`session deleted`); tombstones/receipts preserved for dedup. | Held queue-only rows listed in `/continuations` (non-content); `completed` rows never listed as suppressed. |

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
8. `src/auto-reply/continuation/custody/custody-payload-store.ts` (`:179-240`) — Convergent, idempotent `transferContinuationCustodyPayloadOwnership` and zero-holder `releaseContinuationCustodyPayload` with conditional intent deletion (`WHERE attachment_id = ? AND updated_at = ?`).

### 8.2 Identity-at-Source & Lineage Writers (Cross-DB 3-Phase Protocol)
9. `src/agents/embedded-agent-runner/compaction-successor.ts` (`:196`) — 3-phase `'compaction'` intent protocol (covers `cli-compaction.ts:526`, `compaction-runtime.ts:600`, `compact.queued-execution.ts:420`).
10. `src/config/sessions/session-accessor.sqlite-owner.ts` (`:142-186`), `session-sharing-store.native.ts` (`:303-305`), `session-accessor.sqlite-entry-mutation.ts` (`:118-135`), `session-accessor.sqlite-entry-store.ts` (`:91`) — 3-phase `'handover'` / `'delete'` / `'runtime_swap'` intent protocol for owner reassignment, visibility narrowing, member removal, deletion, and any head-rotating runtime swap (recording `transition_intent_id` at the agent-DB commit).
11. `src/auto-reply/reply/session-reset-cleanup.ts` (`:196-221`) & `src/auto-reply/continuation/session-reset.ts` (`:185, :196`) — Pass committed successor `(toSessionId, toLifecycleRevision)` into `retireReplacedHeadContinuations` / `cancelSessionContinuations`; run 3-phase `'reset_head'` / `'delete'` intent protocol with Phase 3 atomically scrubbing unadmitted delegate claims, failed owed delegates, AND already-queued unadopted delegate interrupted notices.
12. `src/auto-reply/continuation/custody-boot.ts` — Run `reconcileTransitionIntents` on startup; key held-claim / Row 3 / Row 4 recovery exclusively on `obligation_state`; reconcile Row 2b persisted-plan-without-admitted-child rows against `subagent_runs`; reconcile unexecuted `delivery_adoption_receipts`; drain `continuation_payload_transfers`.

### 8.3 Producers, Post-Compaction, Notices, Delivery & Prompt Adoption
13. `src/auto-reply/continuation/delegate-store.ts` & work creation (`work-store.ts`, `work-dispatch-execution.ts`) — Bind `ownerLineageId` / `authorityEpoch` / `resetGeneration` at election creation; compare on claim (never mint by key); carry identity on `retry-exhausted` work debt.
14. `src/auto-reply/continuation/delegate-dispatch.ts` (`:856-885`) & `delegate-spawn-acceptance.ts` (`:19-30`) — §6.4 / Row 2b ordering: `persistChainState` (`plannedChildRunId`) + `confirmAccepted` before `commitPendingDelegateSpawnAcceptance`, with compensation on `"refused"` and forward-only repair on `"confirmed"`/`"uncertain"` (never requeue a possibly running child).
15. `src/auto-reply/continuation/delegate-spawn-interrupted.ts` (`:85-175`), `work-terminal-notice.ts` (`:114-140`), `bracket-election-quarantine.ts` (`:93, :260`) — Pass bound `expectedOwnerLineage` and explicit `ResolutionScope` into atomic `settleContinuationNotice`.
16. `src/auto-reply/reply/post-compaction-delegate-dispatch.ts` (`:466-489`), `src/auto-reply/continuation/delegate-store-post-compaction.ts` (`:251-296`), `delegate-dispatch-recovery.ts` (`:463`), `src/auto-reply/reply/post-compaction-delegate-acceptance.ts` (`:29-65`) — Carry `expectedOwnerLineage` across both no-`flowId` enqueues and staged releases; never silently drop legacy entries lacking metadata (enqueue as `deliveryHoldReason = 'lineage_unproved'`).
17. `src/agents/subagents/announce/subagent-announce.continuation-return.ts` (`:154-187, :245-263`) & `targeting.ts` (`:179-205, :280-330`) — Bind per-recipient `(recipientSessionKey, recipientOwnerLineageId, recipientOriginOccurrence, recipientAuthorityEpoch)` and deterministic delivery ID for every fanout/tree target (including silent direct returns) and fence immediate enqueues.
18. `src/infra/session-delivery-queue-codec.ts` (`:116, :341`), `session-delivery-queue-storage.ts`, `session-delivery-queue.worker.ts` (`:252-270`) — Add `expectedOwnerLineage`, `deliveryHoldReason`, `prepareDeliveryReplayInDatabase`, and `adoptDeliveryEntryForTurnInDatabase` + `delivery_adoption_receipts`.
19. `src/gateway/server-restart-sentinel-delivery.ts` (`:264-375`), `continuation-wake.ts` (`:237`), `session-system-events.ts` (`:166-196`), `session-system-event-adoption.ts` (`:85-141`), `managed-delivery-turn-lifecycle.ts` (`:59-70`) — Retire unconditional stale-refusal dead-lettering for held debts; wake by `entryId` handle; enforce pre-exposure `adoptDeliveryEntryForTurnInDatabase` before injecting payload bytes into the prompt; preserve/lookup adoption receipts across compaction.
20. `src/auto-reply/reply/commands-continuations.ts` (`:65-135, :199-222`) — List held record-backed AND queue-only obligations exclusively via `obligation_state` / `deliveryHoldReason` (never showing completed rows as suppressed, never leaking content); add authenticated old-owner release/disposition distinct from bracket-quarantine cancel.

---

## 9. Planned Verification Matrix (Post-Approval)

Once approved, implementation will ship with RED->GREEN tests + `--revert-proof` for every invariant:
- **(a) Compaction rotation (1 hop and >64 hops, e.g. 70 compactions):** unadopted interrupted notice (record-backed AND queue-entry) + child return deliver **exact once** to continuing head via O(1) `session_owner_lineage_members` (C11 F1 + 🩸 C).
- **(b) Restart & runtime swap:** clean restart (incl. Row 2 attempt recovery) and runtime swap deliver once; distinct tests for sparse->known and known `r1`->different known `r2` without proved edge (refusal) vs with proved edge (delivery) (C9 F6).
- **(c) Multi-branch tree fanout & lost child:** per-recipient authority for parent/sibling/grandchild (incl. silent direct return); one lost child records outcome only; **1 adopted outcome per surviving authorized recipient**, 0 to replacement owners, including second replay after restart.
- **(d) Cross-DB transition-intent fence & interposed settlement:** interpose settlement between Phase 1 (`session_owner_transition_intents` written in `openclaw-state.sqlite`) and Phase 2/3 (`openclaw-agent.sqlite` commit / finalize) -> settlement is fenced (`transition_in_flight`), never certifies old head; simulated crash between Phase 2 and Phase 3 auto-recovers via `reconcileTransitionIntents` and settles once to new head (C11 F2 + 🩸 A + 🌊 1 + DZ1).
- **(e) Pre-exposure adoption fence & both adopt/ack crash orders:** `prepare(r1) -> reset/handover -> adopt` refuses **before payload exposure** (0 bytes injected); Crash Order A (after adopt commit, before vs after transcript persistence, incl. compaction before replay) -> 0 loss if unexecuted, 0 duplicate if executed; Crash Order B (before adopt commit) -> replays once (🩸 B + 🌊 2 + DZ1).
- **(f) `/reset` Rule A (running claim + failed owed delegate + already-queued unadopted notice) & work-notice isolation & genuine handover:** Rule A scrubs all three delegate copies and keeps `obligation_state = 'held_reset_released'` visible in `/continuations` (excluded from pruning); `work` `retry-exhausted` is never scrubbed by delegate Rule A; handover (including same-occurrence actor handover and repeated handovers!) fences new occupant before exposure while keeping recoverable payload for authenticated old owner (🍃 1 + DZ1).
- **(g) Legacy unproved row & unexpected third-incarnation crash:** legacy row lacking `ownerLineageId` is held (`held_unproved`, payload intact, never auto-bound to today's occupant, never `failed_receipt`).
- **(h) Row 2b compensation & forward-only repair (`refused`, `uncertain`, post-confirm CAS failure):** refused `persistChainState`/`confirmAccepted` compensates persisted plan (`dispatched = 0`, no `succeeded` handoff); `"confirmed"`/`"uncertain"` converges forward-only by `childRunId` without requeuing a running child (C11 F3 + 🌊 3 + DZ1).
- **(i) Schema upgrade & catalog gates:** populated synthetic **state v39 -> current** and **fork-v42 -> current** upgrade (incl. pre-migration Row 3 `phase -> obligation_state` backfill + restart -> 0 respawn, 0 notice, visible in `/continuations`) + ambiguous-shape refusal control + `pnpm db:postgres:check` (Vitest + generated outputs + `test/scripts/sqlite-schema-catalog-equivalence.test.ts`) (🍃 2 + DZ1).
- **(j) Multi-hop convergent payload transfer (`A -> B -> C`, failed rewrite, post-rewrite crash, restart):** idempotent convergence to current holder, zero-holder last unlink, foreign-owner refusal (C11 F5 + DZ1).
