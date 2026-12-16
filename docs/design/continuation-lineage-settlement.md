# Continuation Same-Owner Lineage and Atomic Settlement

**Status:** Proposed (Round 6 design-first gate — no product code changes until approved by Astra + reviewers)
**Scope:** Resolves Class A recurring findings from Astra C9 (F2), C10 (F1, F2, F3, F5, F6), and C11 (F1, F2, F3, F5, F6) under the Round 5 Design Constraint and Round 4 Rule A.

---

## 1. Problem Statement and North Star

Continuation obligations (queued elections, claimed delegates, post-compaction handoffs, owed terminal notices, and child return deliveries) currently rely on **session-occurrence equality** (`isSameSessionOccurrence(entry, expectedRequesterOccurrence)`) checked via a **cross-database pre-check** (`assertBeforeCommit` reading `session_nodes` in `openclaw-agent.sqlite` before opening `openclaw-state.sqlite`).

That design has failed across three review rounds for five structural reasons:

1. **C11 F1 — Routine same-owner compaction breaks delivery:** `acceptCompactionSuccessor` (`src/agents/embedded-agent-runner/compaction-successor.ts:196`) rotates `(sessionId, lifecycleRevision)` for the *same* owner. Because `server-restart-sentinel-delivery.ts:264-308` checks exact occurrence equality with no durable lineage graph, a real compaction turns an unadopted interrupted notice into a dead-lettered, payload-less `failed_receipt` (`0/1` events, `0/1` pending).
2. **C11 F2 — `assertBeforeCommit` is not atomic:** `continuation_records` and `delivery_queue_entries` live in `openclaw-state.sqlite` (`src/state/openclaw-state-db.paths.ts:35-43`), whereas `session_nodes` lives in `openclaw-agent.sqlite` (`src/state/openclaw-agent-db.paths.ts:22-36`). `assertBeforeCommit` runs before the state DB transaction opens and reads a different database; a `/reset`, compaction, or handover racing settlement still has a TOCTOU window.
3. **C11 F3 — Rolled-back child with durable `succeeded` handoff:** `delegate-dispatch.ts:856-885` commits `status = 'succeeded'` and `handoff.target = 'subagent_runs'` *before* `params.persistChainState` and `result.confirmAccepted()`. If `persistChainState` throws, rollback runs and `confirmAccepted` is skipped, yet SQLite retains `status = 'succeeded'` and `dispatched: 1`.
4. **C11 F5 — Post-commit payload transfer failure:** `transferContinuationCustodyPayloadOwnership` (`src/auto-reply/continuation/custody/custody-payload-store.ts:179`) runs *after* the SQLite delete/scrub commits. If the file rewrite fails or the process crashes in between, the payload file retains the departed record's `recordId` and the surviving final holder cannot unlink it on restart.
5. **C11 F6 — Best-effort refusal label is not a recoverable obligation:** `REFUSED_INTERRUPTED_NOTICE_PHASE` is stamped best-effort on record-backed rows only (preceding `refuseStaleAuthorityReplay`, absent on queue-entry notices), and `enqueueQueueEntryInterruptedNotice` (`src/auto-reply/reply/post-compaction-delegate-acceptance.ts:33-42`) silently drops notices lacking `sourceSessionId`/`sourceLifecycleRevision`.

**North Star (Round 5 Design Constraint):**
- Routine same-owner swaps (**compaction rotation, Gateway restart, model/runtime swap**) preserve the prince's intent: the promise follows the continuing head via a **durably recorded same-owner lineage**, delivers **exactly once**, keeps the tree intact, and never lets one lost child cascade to surviving branches.
- Delivery authority **never** falls back to session-key matching.
- **Unproved links** retain the obligation recoverably (never a payload-less `failed_receipt` or silent drop).
- **`/reset` Rule A** remains scoped strictly to already-claimed, **unadmitted** delegate records and failed still-owed delegates (scrub payload immediately, retain non-content custody, fence paused claimants); queued elections and admitted children remain intact.
- **Genuine authority handover** refuses delivery to the new occupant while keeping recoverable custody for the original authorized owner (never erases).
- **Lineage/authority evaluation and settlement execute in ONE atomic `BEGIN IMMEDIATE` transaction in `openclaw-state.sqlite`.**

---

## 2. Durable Same-Owner Lineage Schema (`openclaw-state.sqlite`)

To make lineage evaluation and obligation settlement a **single SQLite `BEGIN IMMEDIATE` transaction** with zero cross-DB TOCTOU, the durable lineage state lives in `openclaw-state.sqlite` (`src/state/openclaw-state-schema.sql`), alongside `continuation_records` and `delivery_queue_entries`.

### 2.1 Tables

```sql
-- Authoritative current head for each session key inside openclaw-state.sqlite.
CREATE TABLE IF NOT EXISTS session_owner_heads (
  agent_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  owner_lineage_id TEXT NOT NULL,
  current_session_id TEXT NOT NULL,
  current_lifecycle_revision TEXT NOT NULL,
  authority_epoch INTEGER NOT NULL DEFAULT 1,
  reset_revoked_epoch INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, session_key)
);

-- Append-only durable transition edges proving same-owner continuity or revocation.
CREATE TABLE IF NOT EXISTS session_owner_lineage_edges (
  agent_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  from_session_id TEXT NOT NULL,
  from_lifecycle_revision TEXT NOT NULL,
  to_session_id TEXT NOT NULL,
  to_lifecycle_revision TEXT NOT NULL,
  owner_lineage_id TEXT NOT NULL,
  transition_kind TEXT NOT NULL CHECK (
    transition_kind IN ('compaction', 'restart', 'runtime_swap', 'reset_head', 'handover', 'delete')
  ),
  preserves_same_owner INTEGER NOT NULL CHECK (preserves_same_owner IN (0, 1)),
  resulting_authority_epoch INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, session_key, from_session_id, from_lifecycle_revision)
);

CREATE INDEX IF NOT EXISTS idx_session_owner_lineage_edges_lineage
  ON session_owner_lineage_edges (agent_id, session_key, owner_lineage_id, created_at);

-- Durable pending payload-ownership transfers (closes C11 F5).
CREATE TABLE IF NOT EXISTS continuation_payload_transfers (
  attachment_id TEXT PRIMARY KEY,
  from_record_id TEXT NOT NULL,
  to_record_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

### 2.2 New / Updated Columns on Existing Tables

- `continuation_records`:
  - `owner_lineage_id TEXT` (nullable only for pre-migration legacy rows; populated on all new creates/claims)
  - `origin_authority_epoch INTEGER` (epoch at claim/election; compared against `reset_revoked_epoch` for Rule A)
  - `obligation_state TEXT` (`'owed' | 'held_unproved' | 'held_handover' | 'held_reset_released' | 'settled' | 'refused'`, replacing the overloaded best-effort `REFUSED_INTERRUPTED_NOTICE_PHASE` string for state decisions while keeping human-readable `phase` text in sync)
- `delivery_queue_entries` (encoded in the existing JSON payload / typed envelope in `src/infra/session-delivery-queue-codec.ts`):
  - `expectedOwnerLineage?: { ownerLineageId: string; sessionId: string; lifecycleRevision: string; authorityEpoch: number }` (replaces bare `expectedRequesterOccurrence` for new rows; legacy rows with only `expectedRequesterOccurrence` are handled explicitly as unproved unless an exact `(sessionId, lifecycleRevision)` match holds)
  - `deliveryHoldReason?: 'reset_hold' | 'lineage_unproved' | 'handover_held'` (row remains `status = 'pending'`, recoverable, never dead-lettered into a payload-less `failed_receipt`).

### 2.3 Writers of `session_owner_heads` and `session_owner_lineage_edges`

Every lifecycle transition that mutates a session's `(sessionId, lifecycleRevision)` or authority writes to `openclaw-state.sqlite`:

| Writer | Location | `transition_kind` | `preserves_same_owner` | Effect on `session_owner_heads` |
|---|---|---|---|---|
| Initial session creation / first continuation bind | `src/auto-reply/continuation/custody/custody-store.worker.ts` (lazy seed when row absent & verified against current `session_nodes`) | *(seed)* | — | Mints `owner_lineage_id` (UUIDv7), sets `(current_session_id, current_lifecycle_revision)`, `authority_epoch = 1`, `reset_revoked_epoch = 0`. |
| Compaction rotation | `acceptCompactionSuccessor` (`src/agents/embedded-agent-runner/compaction-successor.ts:196`) | `'compaction'` | `1` | Keeps `owner_lineage_id` & `authority_epoch`; records `previous -> current` from `admissionTransition`; updates `(current_session_id, current_lifecycle_revision)`. |
| Restart recovery | `runContinuationCustodyBoot` (`src/auto-reply/continuation/custody-boot.ts`) | `'restart'` | `1` | If `session_nodes` matches `session_owner_heads.(current_session_id, current_lifecycle_revision)`, confirms head (no-op). If `session_owner_heads` is absent (upgrade from pre-lineage DB), seeds head from `session_nodes`. **If `session_nodes` rotated without an edge (crash between DBs), does NOT synthesize an edge** — obligations resolve as `unproved` and hold recoverably. |
| Model / runtime swap | Runtime/model swap commit path (same owner, new `lifecycleRevision` or `sessionId`) | `'runtime_swap'` | `1` | Keeps `owner_lineage_id` & `authority_epoch`; appends `from -> to` edge; updates head. |
| `/reset` and `/new` | `retireReplacedHeadContinuations` (`src/auto-reply/continuation/session-reset.ts:196`, called from `src/auto-reply/reply/session-reset-cleanup.ts:218`) | `'reset_head'` | `1` *(for queued/admitted)* / revokes unadmitted via `reset_revoked_epoch` | In **ONE `BEGIN IMMEDIATE` transaction**: increments `authority_epoch`, sets `reset_revoked_epoch = authority_epoch`, records `reset_head` edge to new `(sessionId, lifecycleRevision)`, and applies Rule A scrub to all unadmitted `running` claims & failed still-owed delegates with `origin_authority_epoch < authority_epoch`. |
| Genuine authority handover | Recipient-authority handover writer (`src/config/sessions/session-recipient-authority*.ts` / gateway handover) | `'handover'` | `0` | Mints **new** `owner_lineage_id`, increments `authority_epoch`, records `handover` edge (`preserves_same_owner = 0`), updates head. Existing obligations keep their old `owner_lineage_id` and transition to `held_handover` (never delivered to new occupant, never erased). |
| Session delete | `cancelSessionContinuations` (`src/auto-reply/continuation/session-reset.ts:185`) | `'delete'` | `0` | Increments `authority_epoch`, records `delete` edge (`preserves_same_owner = 0`), terminalizes all `continuation_records` to `cancelled` in the same `BEGIN IMMEDIATE` transaction. |

**Crash between `openclaw-agent.sqlite` and `openclaw-state.sqlite` during compaction:**
`acceptCompactionSuccessor` writes `session_nodes` first and then commits the `compaction` edge into `openclaw-state.sqlite` (retrying synchronously on transient SQLITE_BUSY). If the process crashes after `session_nodes` commits and before `session_owner_lineage_edges` commits:
- On restart, `session_owner_heads` still points at `(s1, r1)` while `session_nodes` points at `(s2, r2)`.
- Because the edge `(s1, r1) -> (s2, r2)` is absent, **no delivery occurs by key-matching**; obligations stay `held_unproved` (recoverable, payload intact) until either the compaction journal replay commits the edge or the operator reconciles via `/continuations`. No payload is lost and no wrong occupant receives it.

---

## 3. Producer Owner-Identity Contract

Every producer captures `{ ownerLineageId, sessionId, lifecycleRevision, authorityEpoch }` from `session_owner_heads` (seeded from `session_nodes` if first use) at the moment the obligation is created or claimed:

1. **Delegate claim (`claimContinuationSpawnAttempt` / `consumePendingDelegates` in `src/auto-reply/continuation/delegate-store.ts`):**
   - Reads `session_owner_heads` inside the claim transaction in `openclaw-state.sqlite` and writes `owner_lineage_id`, `origin_authority_epoch`, and `claimedRequesterOccurrence` onto the `continuation_records` row atomically with the `queued -> running` claim.
2. **Record-backed interrupted notice (`deliverOwedDelegateNotice` in `src/auto-reply/continuation/delegate-spawn-interrupted.ts:89`):**
   - Reads `owner_lineage_id`, `origin_authority_epoch`, and `claimedRequesterOccurrence` from the `continuation_records` row and passes them into `settleContinuationNotice` (which re-reads and validates inside the `BEGIN IMMEDIATE` transaction).
3. **Queue-entry post-compaction interrupted notice (`enqueueQueueEntryInterruptedNotice` in `src/auto-reply/reply/post-compaction-delegate-acceptance.ts:29`):**
   - Carries `expectedOwnerLineage` from the post-compaction queue entry (`sourceOwnerLineageId`, `sourceSessionId`, `sourceLifecycleRevision`, `sourceAuthorityEpoch`).
   - **Never silently returns** when lineage fields are absent (fixes C11 F6): if a legacy queue entry lacks lineage metadata, it enqueues the notice with `deliveryHoldReason = 'lineage_unproved'` so the obligation is durably retained and visible for recovery rather than dropped.
4. **Work terminal notice (`src/auto-reply/continuation/work-terminal-notice.ts:114`):**
   - Uses the exact same `settleContinuationNotice` atomic path with `expectedOwnerLineage` captured at work election/claim.
5. **Child return deliveries (`enqueueContinuationReturnDeliveries` / `subagent-announce`):**
   - Admitted children carry `requesterOwnerLineageId` + `requesterOriginOccurrence` + `requesterAuthorityEpoch` from spawn acceptance; return settlement resolves the continuing head of `requesterOwnerLineageId` so ordinary compaction/restart/runtime swap delivers child returns **once** to the continuing head, while genuine handover holds them recoverably.

---

## 4. Consumer Resolution Algorithm (`resolveSameOwnerHeadInDatabase`)

All consumers (notice settlement, queue replay, post-compaction dispatch, `/continuations` listing) call one shared, pure SQLite function inside `openclaw-state.sqlite`:

```ts
type LineageResolution =
  | { kind: "match_current"; head: SessionOwnerHead }
  | { kind: "match_successor"; head: SessionOwnerHead; hops: number }
  | { kind: "revoked_reset"; head: SessionOwnerHead }
  | { kind: "revoked_handover"; head: SessionOwnerHead }
  | { kind: "revoked_deleted" }
  | { kind: "unproved"; reason: "head_missing" | "lineage_missing" | "edge_chain_broken" };
```

**Algorithm (executed inside `BEGIN IMMEDIATE` on `openclaw-state.sqlite`, bounded to `MAX_LINEAGE_HOPS = 64`):**

1. Load `head` from `session_owner_heads` for `(agentId, sessionKey)`. If absent -> `{ kind: "unproved", reason: "head_missing" }`.
2. If `expected` lacks `ownerLineageId` (pre-migration legacy row):
   - If `expected.sessionId === head.current_session_id && expected.lifecycleRevision === head.current_lifecycle_revision` and not reset-revoked -> `{ kind: "match_current", head }`.
   - Otherwise -> `{ kind: "unproved", reason: "lineage_missing" }` (never infer continuity from `sessionKey`!).
3. If `expected.ownerLineageId !== head.owner_lineage_id`:
   - Check latest edge from `expected.ownerLineageId`: if `transition_kind === 'delete'` -> `{ kind: "revoked_deleted" }`; if `transition_kind === 'handover'` -> `{ kind: "revoked_handover", head }`; otherwise -> `{ kind: "unproved", reason: "edge_chain_broken" }`.
4. Same `owner_lineage_id`:
   - For **unadmitted** claims / interrupted notices (`scope === "unadmitted_claim"`): if `expected.authorityEpoch < head.reset_revoked_epoch` -> `{ kind: "revoked_reset", head }` (Rule A applies).
   - If `(expected.sessionId, expected.lifecycleRevision) === (head.current_session_id, head.current_lifecycle_revision)` -> `{ kind: "match_current", head }`.
   - Walk forward in `session_owner_lineage_edges` starting from `(expected.sessionId, expected.lifecycleRevision)` following edges where `owner_lineage_id = head.owner_lineage_id`:
     - If an edge has `preserves_same_owner = 0` -> return `revoked_handover` / `revoked_deleted`.
     - If `scope === "unadmitted_claim"` and an edge has `transition_kind === 'reset_head'` -> return `revoked_reset`.
     - If the walk reaches `(head.current_session_id, head.current_lifecycle_revision)` -> `{ kind: "match_successor", head, hops }`.
   - If the chain breaks before reaching `head` -> `{ kind: "unproved", reason: "edge_chain_broken" }`.

---

## 5. The ONE Atomic Settlement Transaction (`BEGIN IMMEDIATE`)

All notice settlements, queue-replay adoptions, `/reset` scrubs, and handover holds run inside `openclaw-state.sqlite` using `database.db.exec("BEGIN IMMEDIATE")` (via the existing single-writer SQLite state worker in `src/state/openclaw-state-db.ts` / `custody-store.worker.ts`):

### 5.1 Record-Backed Notice Settlement (`settleContinuationNoticeInDatabase`)

Inside **one `BEGIN IMMEDIATE` transaction**:
1. Read `continuation_records` row by `recordId`; enforce CAS `expectedRevision` and `terminalNoticePending != null`.
2. Call `resolveSameOwnerHeadInDatabase(db, { agentId, sessionKey, expected, scope: "unadmitted_claim" })`.
3. Branch atomically:
   - **`match_current` or `match_successor`:**
     - Insert into `delivery_queue_entries` (insert-if-absent by deterministic `idempotencyKey`) stamped with `head`'s current `(ownerLineageId, current_session_id, current_lifecycle_revision, authority_epoch)` so replay targets the continuing head.
     - Patch `continuation_records`: `terminal_notice_pending = NULL`, `obligation_state = 'settled'`, `revision = revision + 1`.
     - Commit.
   - **`revoked_reset` (Rule A):**
     - Do **not** insert a delivery queue row.
     - Patch `continuation_records`: `phase = 'Held after session reset: payload released'`, `obligation_state = 'held_reset_released'`, `state_json = scrubResetClaimStateJson(state_json)`, `attachment_id = NULL`, `terminal_notice_pending = NULL`, `revision = revision + 1` (and record durable payload transfer if co-holders exist; see §6.6).
     - Commit.
   - **`revoked_handover`:**
     - Do **not** insert a delivery queue row for the new occupant.
     - Patch `continuation_records`: keep `terminal_notice_pending` and payload intact, set `obligation_state = 'held_handover'`, `phase = 'Held: authority handed over'`, `revision = revision + 1`.
     - Commit.
   - **`unproved`:**
     - Do **not** insert a delivery queue row and do **not** clear `terminal_notice_pending` or scrub payload.
     - Patch `continuation_records`: `obligation_state = 'held_unproved'`, `phase = 'Held: owner lineage unproved'`, `revision = revision + 1`.
     - Commit.
   - **`revoked_deleted`:**
     - Patch `continuation_records`: `status = 'cancelled'`, `terminal_notice_pending = NULL`, `obligation_state = 'refused'`, scrub attachment.
     - Commit.

### 5.2 Queue Replay & Prompt Adoption (`deliverPendingSessionDelivery` / `completeSessionDeliveryEntry`)

When `server-restart-sentinel-delivery.ts` replays a pending `delivery_queue_entries` row (including post-compaction queue-entry notices and child returns):
1. Calls a single state-worker command `resolveAndPrepareDeliveryReplayInDatabase(db, { entryId })` inside `BEGIN IMMEDIATE`:
   - Evaluates `resolveSameOwnerHeadInDatabase(db, ...)` against `session_owner_heads` + `session_owner_lineage_edges`.
   - **`match_current` or `match_successor`:** clears any prior `delivery_hold_reason`, returns the resolved target `(head.current_session_id, head.current_lifecycle_revision, head.authority_epoch)` to enqueue into the continuing head's prompt wake.
   - **`unproved`:** sets `delivery_hold_reason = 'lineage_unproved'` on the `pending` row (keeps payload intact!), returns `{ outcome: "deferred_held" }`. **Never throws `SessionDeliveryDeadLetteredError`.**
   - **`revoked_handover`:** sets `delivery_hold_reason = 'handover_held'` on the `pending` row (keeps payload intact for original owner!), returns `{ outcome: "deferred_held" }`.
   - **`revoked_reset` (Rule A, unadmitted notice only):** transitions the row to `held_reset_released` (scrubs notice body, keeps non-content receipt) or dead-letters with explicit reset-scrubbed reason if already represented on `continuation_records`.
   - **`revoked_deleted`:** dead-letters the row cleanly (`session deleted`).
2. At **prompt adoption** (`completeSessionDeliveryEntry`), the completion transaction re-verifies `resolveSameOwnerHeadInDatabase` inside `BEGIN IMMEDIATE` before marking `delivery_queue_entries.status = 'completed'`, guaranteeing **exact once-only delivery** even if a swap races between replay enqueue and prompt adoption.

Because `acceptCompactionSuccessor`, `retireReplacedHeadContinuations`, `cancelSessionContinuations`, handover, `settleContinuationNoticeInDatabase`, and `completeSessionDeliveryEntry` all serialize on `openclaw-state.sqlite`'s `BEGIN IMMEDIATE` write lock, **`assertBeforeCommit` is completely removed** (closing C11 F2).

---

## 6. Failure-Mode Handling (All Required Cases + C11 F3/F5/F6)

### 6.1 Failed or Unproved Lineage Link (C11 F1, C11 F6)
- Never dead-letter to a payload-less `failed_receipt` and never silently drop (`return` without writing).
- Record-backed rows keep `terminal_notice_pending` + payload and set `obligation_state = 'held_unproved'`.
- Queue-entry rows stay `status = 'pending'` with `delivery_hold_reason = 'lineage_unproved'` and full payload.
- Visible in `/continuations` as held (no content leaked to an unproven occupant); recoverable once lineage is proved or via explicit `/continuations reconcile`.

### 6.2 `/reset` Rule A (Unadmitted Claims & Failed Owed Notices)
- Scoped strictly to `kind = 'delegate'` where (`status = 'running' && handoff IS NULL`) OR (`status = 'failed' && terminal_notice_pending = 'delegate-spawn-interrupted'`).
- Inside the `/reset` `BEGIN IMMEDIATE` transaction: bumps `reset_revoked_epoch`, scrubs `state_json` (`task -> "[released on session reset]"`, deletes attachment fields), sets `attachment_id = NULL`, `phase = "Held after session reset: payload released"`, `obligation_state = 'held_reset_released'`.
- Queued elections (`status = 'queued'`) and admitted children (`handoff.target = 'subagent_runs'`) are untouched and follow the continuing owner.
- A paused claimant resuming after `/reset` hits the CAS revision mismatch / `revoked_reset` verdict inside its commit transaction -> unwinds cleanly without spawning a successor child, without emitting a successor notice, and without resurrecting scrubbed bytes.

### 6.3 Genuine Authority Handover
- Writes `transition_kind = 'handover'`, `preserves_same_owner = 0`, new `owner_lineage_id`, incremented `authority_epoch`.
- New occupant never receives old owner's notices, delegates, or child returns.
- Old owner's obligations are **not erased**: held with `obligation_state = 'held_handover'` / `delivery_hold_reason = 'handover_held'`, visible in `/continuations` as non-content held custody.

### 6.4 Late Old Claimant
- An in-flight worker from `(s1, r1)` waking up after compaction `(s2, r2)`, `/reset`, or handover tries to commit its spawn acceptance or notice settlement in `openclaw-state.sqlite`:
  - After `/reset` or handover: `resolveSameOwnerHeadInDatabase` returns `revoked_reset` / `revoked_handover` (and CAS `expectedRevision` fails if `/reset` already updated the row) -> fenced cleanly, no duplicate child, no resurrected payload.
  - After same-owner compaction: if the record is still owned by this claim (CAS matches) and `resolveSameOwnerHeadInDatabase` returns `match_successor`, the settlement targets `(s2, r2)` once; if a newer claimant already superseded the revision, CAS rejects the stale claimant.

### 6.5 Swap Racing Settlement
- Because both the swap writer (`acceptCompactionSuccessor`, `retireReplacedHeadContinuations`, handover) and settlement (`settleContinuationNoticeInDatabase`, `completeSessionDeliveryEntry`) acquire `BEGIN IMMEDIATE` on `openclaw-state.sqlite`, SQLite strictly serializes them:
  - Swap commits first -> settlement reads the post-swap `session_owner_heads` + edge inside its transaction (delivers to new head on compaction, scrubs/holds on `/reset` or handover).
  - Settlement commits first -> swap reads the settled state (and if the swap is `/reset` or handover, the already-enqueued row is re-checked at replay/adoption inside `BEGIN IMMEDIATE`, so it still cannot leak to a revoked occupant).

### 6.6 Rejected Write / Rolled-Back Child (C11 F3)
In `src/auto-reply/continuation/delegate-dispatch.ts:856-885`:
- **Current bug:** `commitPendingDelegateSpawnAcceptance` (`status = 'succeeded'`, `handoff = subagent_runs`) and `commitPlannedChainState` run *before* `params.persistChainState` and `result.confirmAccepted()`. A rejected `persistChainState` rolls back the child but leaves SQLite at `status = 'succeeded'` and `dispatched: 1`.
- **Fix:**
  1. Persist the planned chain state to the requester session (`params.persistChainState(acceptedTerminalChainState)`) **before** marking `continuation_records.status = 'succeeded'`.
  2. Call `result.confirmAccepted()` **before** committing `status = 'succeeded'` (while the custody row is still `running` with `spawnAttempt.childRunId` recorded durably, so crash recovery can still reconcile an admitted child via `subagent_runs`).
  3. Only after both `persistChainState` and `confirmAccepted` succeed (or `confirmAccepted` returns `"uncertain"`), commit `commitPendingDelegateSpawnAcceptance` (`status = 'succeeded'`, `handoff = subagent_runs`) and `commitPlannedChainState(dispatchChainId)`.
  4. If `persistChainState` throws or `confirmAccepted` returns `"refused"`, run `result.rollbackAccepted()` and transition the `running` record to `failed` / `requeued` — SQLite never records `status = 'succeeded'` or `handoff.target = 'subagent_runs'` for a rolled-back child, and `dispatched` stays `0`.

### 6.7 Post-Commit Payload Transfer Failure (C11 F5)
- Inside the same `BEGIN IMMEDIATE` transaction that deletes or scrubs a `continuation_records` row referencing `attachment_id`:
  - Query surviving `continuation_records` rows still referencing `attachment_id`.
  - If `count > 0` and the releasing row was the current on-disk owner, `INSERT OR REPLACE INTO continuation_payload_transfers(attachment_id, from_record_id, to_record_id, updated_at)` in the **same transaction**.
  - After commit, execute `transferContinuationCustodyPayloadOwnership` and delete the `continuation_payload_transfers` row on success.
  - If the filesystem write fails or the process crashes after SQLite commit, the `continuation_payload_transfers` row remains durable. On the next release of `attachment_id` OR during `reconcileContinuationCustodyPayloads` at startup, pending rows in `continuation_payload_transfers` are replayed idempotently (and `releaseContinuationCustodyPayload` permits unlink whenever `continuation_records` has `0` surviving holders for `attachment_id` and `recordId` matches either the file's `recordId` or a recorded transfer chain).

---

## 7. Complete State and Transition Table

Every existing continuation and delivery-queue state is placed below, including `"Held after session reset: payload released"`, restart while held, and the cold-crash held row (`openclaw#1615`).

| # | Entity & State | Durable Representation | Same-Owner Swap (Compaction / Restart / Runtime Swap) | `/reset` or `/new` (Head Swap) | Genuine Authority Handover | Session `delete` | Explicit `/continuations` Command |
|---|---|---|---|---|---|---|---|
| 1 | **Delegate / Work `queued`** | `continuation_records`: `status='queued'`, payload intact | Survives; rebinds to continuing head via `match_successor` | Survives (`survivesHeadSwap=true`); queued elections kept | Held (`obligation_state='held_handover'`); not dispatched to new owner | `status='cancelled'`, payload released | `cancel`: `cancelled` + payload released |
| 2 | **Delegate `running` (active unadmitted claim)** | `status='running'`, `handoff=NULL`, payload intact | Continues if `match_successor`; stale claimant fenced by CAS | **Rule A:** transitions to Row 3 (`"Held after session reset: payload released"`), payload scrubbed atomically | Transitions to `held_handover` (payload retained for original owner; claimant fenced) | `status='cancelled'`, payload released | `cancel`: `cancelled` + payload released |
| 3 | **Delegate `running` — `"Held after session reset: payload released"`** (Row 2 / Rule A) | `status='running'`, `handoff=NULL`, `phase='Held after session reset: payload released'`, `obligation_state='held_reset_released'`, `attachment_id=NULL`, `task='[released on session reset]'` | Stays in Row 3 (no spawn, no notice, payload remains absent) | Idempotent no-op (remains Row 3) | Remains Row 3 (non-content custody only) | `status='cancelled'` | Listed as held (non-content); `cancel`: `cancelled` |
| 4 | **Restart while held** (Row 3 across Gateway restart) | Same durable row as Row 3 on reboot (`runContinuationCustodyBoot`) | **Stays held in Row 3**; boot recovery does NOT re-claim, re-spawn, or emit a notice; paused pre-crash claimant is gone/fenced | Idempotent no-op | Remains Row 3 | `status='cancelled'` | Listed as held (non-content); `cancel`: `cancelled` |
| 5 | **Cold-crash held row (`openclaw#1615`)** | Process crashes cold mid-claim / mid-boundary leaving a held/ambiguous row before normal transition commits | **Owned by `openclaw#1615`, after GATES.** This design preserves its fail-closed invariant: an unverified cold-crash row never auto-dispatches or leaks payload; `resolveSameOwnerHeadInDatabase` yields `unproved` -> remains held recoverably until `#1615` recovery/reconcile rules run. | **Owned by `openclaw#1615`, after GATES** (Rule A scrub applies if row is an unadmitted `running` delegate claim) | **Owned by `openclaw#1615`, after GATES** (remains held, never delivered to new owner) | `status='cancelled'` | Listed as held; `cancel`/`reconcile` per `#1615` |
| 6 | **Delegate `succeeded` + `handoff = subagent_runs`** (admitted child) | `status='succeeded'`, `handoff={target:'subagent_runs', childRunId}` | Survives; child completion return resolves continuing head via `match_successor` and delivers once | Survives (admitted child keeps accounting & reconciles; never scrubbed by Rule A) | Child completes; return delivery held (`handover_held`) for original owner | Child cancelled/reconciled; record `cancelled` | Listed if child live; `cancel` stops child |
| 7 | **Post-compaction `succeeded` + `handoff = session_delivery_queue`** | `status='succeeded'`, `handoff={target:'session_delivery_queue', entryId}` | Queue entry follows `match_successor` to continuing head | Sets `cancel_requested_at = now` if child unaccepted (fences drain) | Held (`handover_held`), not spawned under new owner | Sets `cancel_requested_at = now`; queue entry dead-lettered | `cancel`: sets `cancel_requested_at` |
| 8 | **Failed with owed terminal notice** (`terminal_notice_pending IS NOT NULL`) | `status='failed'`, `terminal_notice_pending IN ('delegate-spawn-interrupted','retry-exhausted','turn-interrupted')` | Settles atomically via `BEGIN IMMEDIATE` to continuing head (`match_successor`) once; if link unproved -> `obligation_state='held_unproved'` (payload retained) | **Rule A** (for `delegate-spawn-interrupted`): scrubbed to Row 3 (`held_reset_released`, `terminal_notice_pending=NULL`) | Kept recoverable: `obligation_state='held_handover'`, payload & `terminal_notice_pending` preserved | `status='cancelled'`, `terminal_notice_pending=NULL`, payload released | Listed as held when `held_*`; `cancel` clears |
| 9 | **Bracket-election quarantine** | `status='failed'`, `ended_at=MAX_SAFE_INTEGER`, `phase='Bracket election quarantined'` | Remains quarantined across swaps/restarts | Remains quarantined (excluded from Rule A & auto-cancel) | Remains quarantined | Remains quarantined unless explicit delete-cleanup | `reconcile`: `status='cancelled'`, `ended_at=now` |
| 10 | **Fold cohort `held`** (incl. R20/R21 cold-restart refusal holds) | `continuation_fold_cohorts`: `state='held'` | Remains held across cold restarts | Remains held | Remains held (no unauthorized payment) | Cleaned on session delete | Listed in `/continuations` as held (no content) |
| 11 | **Refused `subagent_runs` completion** | `subagent_runs`: `delivery.status='discarded'`, `suppressCompletionDelivery=true`, `completion!=NULL` | Remains held | Remains held | Remains held (no leak to new occupant) | Purged on session delete | Listed in `/continuations` as held (no content) |
| 12 | **Work `running` (active wake turn)** | `kind='work'`, `status='running'` | Continues / recovers if `match_successor` | `status='cancelled'` (`survivesHeadSwap=false` for running work) | `status='cancelled'` / fenced | `status='cancelled'` | `cancel`: `cancelled` |
| 13 | **Terminal `cancelled` / settled `failed`** | `status IN ('cancelled','failed')`, `terminal_notice_pending=NULL` | Terminal no-op | Terminal no-op | Terminal no-op | Terminal no-op | Not listed as live |
| 14 | **`delivery_queue_entries`: `pending` (live / `reset_hold` / `lineage_unproved` / `handover_held`)** | `delivery_queue_entries`: `status='pending'`, `delivery_hold_reason` | `match_current`/`match_successor` -> replay & adopt once (`completed`); `unproved` -> `pending` + `lineage_unproved` (never dead-lettered!) | `reset_hold` up to `CONTINUATION_RESET_HOLD_MAX_MS`; Rule A unadmitted notice scrubbed | `pending` + `handover_held` (payload retained, never delivered to new owner) | `status='failed'` (dead-lettered: session deleted) | Reconcilable when held; `completed` after adoption |

---

## 8. Call-Site Inventory (Source-Verified)

*(Note: `openclaw-modeb-reds` is not indexed in the local GitNexus server — indexed `openclaw` repos predate Round 2–5 symbols — so every call site below was verified directly via repository-wide ripgrep across `src/`.)*

### 8.1 Schema & State DB (`openclaw-state.sqlite`)
1. `src/state/openclaw-state-schema.sql` — Add `session_owner_heads`, `session_owner_lineage_edges`, `continuation_payload_transfers`, and `owner_lineage_id` / `origin_authority_epoch` / `obligation_state` columns on `continuation_records` (+ migration statements).
2. `src/auto-reply/continuation/custody/session-owner-lineage.kernel.ts` *(new focused kernel module)* — Pure synchronous SQLite helpers: `ensureSessionOwnerHeadInDatabase`, `recordSessionOwnerTransitionInDatabase`, `resolveSameOwnerHeadInDatabase`.
3. `src/auto-reply/continuation/custody/custody-record-codec.ts` — Encode/decode `ownerLineageId`, `originAuthorityEpoch`, `obligationState`.
4. `src/auto-reply/continuation/custody/custody-store.types.ts` & `custody-store.worker-contract.ts` — Add lineage transition commands and `expectedOwnerLineage` on settlement inputs; remove cross-DB `assertBeforeCommit` hook from `settleContinuationNotice`.
5. `src/auto-reply/continuation/custody/custody-store.worker-handoffs.ts` — Update `settleContinuationNoticeInDatabase` (`:58`) to call `resolveSameOwnerHeadInDatabase` inside the `BEGIN IMMEDIATE` transaction and handle all 5 verdicts atomically.
6. `src/auto-reply/continuation/custody/custody-store.worker.ts` — Wire `BEGIN IMMEDIATE` lineage writes, `/reset` atomic head-bump + Rule A scrub, and `continuation_payload_transfers` writes on delete/scrub.
7. `src/auto-reply/continuation/custody/custody-store.ts` — Remove `assertBeforeCommit` pre-check on `settleContinuationNotice` (`:496`); replay pending `continuation_payload_transfers` after commit and on reconcile.
8. `src/auto-reply/continuation/custody/custody-payload-store.ts` — Make `transferContinuationCustodyPayloadOwnership` (`:179`) and `releaseContinuationCustodyPayload` (`:211`) idempotent with `continuation_payload_transfers` + SQLite co-holder count.

### 8.2 Lineage Writers
9. `src/agents/embedded-agent-runner/compaction-successor.ts` — In `acceptCompactionSuccessor` (`:196`), record `transition_kind = 'compaction'`, `preserves_same_owner = 1` in `openclaw-state.sqlite` using `admissionTransition` (covers all 3 production callers: `cli-compaction.ts:526`, `compaction-runtime.ts:600`, `compact.queued-execution.ts:420`).
10. `src/auto-reply/continuation/custody-boot.ts` — Reconcile `session_owner_heads` on restart (`transition_kind = 'restart'` when matching; never synthesize edges on unexplained rotation) and drain pending `continuation_payload_transfers`.
11. `src/auto-reply/continuation/session-reset.ts` — In `retireReplacedHeadContinuations` (`:196`) and `cancelSessionContinuations` (`:185`), atomically record `reset_head` / `delete` in `session_owner_heads` + `session_owner_lineage_edges` inside the same `BEGIN IMMEDIATE` transaction as the Rule A scrub / cancellation.
12. `src/config/sessions/session-recipient-authority*.ts` (handover writer) — Record `transition_kind = 'handover'`, `preserves_same_owner = 0` in `openclaw-state.sqlite`.

### 8.3 Producers & Consumers
13. `src/auto-reply/continuation/delegate-store.ts` — Capture `ownerLineageId` + `originAuthorityEpoch` inside `claimContinuationSpawnAttempt` / `consumePendingDelegates`.
14. `src/auto-reply/continuation/delegate-dispatch.ts` (`:856-885`) — Reorder `params.persistChainState` and `result.confirmAccepted()` **before** `commitPendingDelegateSpawnAcceptance` and `commitPlannedChainState` (closes C11 F3).
15. `src/auto-reply/continuation/delegate-spawn-interrupted.ts` (`:85-175`) — Pass `expectedOwnerLineage` into atomic `settleContinuationNotice`; remove cross-DB pre-check.
16. `src/auto-reply/continuation/work-terminal-notice.ts` (`:114-140`) — Pass `expectedOwnerLineage` into atomic `settleContinuationNotice`.
17. `src/auto-reply/reply/post-compaction-delegate-acceptance.ts` (`:29-65`) — Carry `expectedOwnerLineage` in `enqueueQueueEntryInterruptedNotice`; never silently drop when lineage metadata is absent (enqueue as `delivery_hold_reason = 'lineage_unproved'`).
18. `src/infra/session-delivery-queue-codec.ts` (`:116, :341`) & `src/infra/session-delivery-queue-storage.ts` — Add `expectedOwnerLineage` and `deliveryHoldReason` to the queue row schema; add atomic `BEGIN IMMEDIATE` replay-check and adoption-check worker operations.
19. `src/gateway/server-restart-sentinel-delivery.ts` (`:264-375`) — Replace exact `isSameSessionOccurrence` + best-effort `REFUSED_INTERRUPTED_NOTICE_PHASE` + `refuseStaleAuthorityReplay` with the atomic `resolveAndPrepareDeliveryReplayInDatabase` verdict (delivers once on `match_current` / `match_successor`, holds recoverably on `unproved` / `handover_held`, never dead-letters compaction rotation).
20. `src/auto-reply/reply/commands-continuations.ts` (`:65-135`) — Surface `obligation_state` (`held_reset_released`, `held_unproved`, `held_handover`) and `delivery_hold_reason` consistently without leaking payloads.

---

## 9. Planned Verification Matrix (Post-Approval)

Once approved, implementation will ship with RED->GREEN tests + `--revert-proof` for every new/fixed invariant:
- **(a) Compaction rotation:** unadopted interrupted notice (record-backed AND queue-entry) + child return deliver **exact once** to `(s2, r2)` after real `acceptCompactionSuccessor` (fixes C11 F1).
- **(b) Restart & runtime swap:** same-owner restart / runtime swap delivers once to continuing head.
- **(c) Lost child in multi-branch tree:** one child fails/dies -> recorded child outcome only; surviving sibling branches complete and deliver to continuing head.
- **(d) Swap racing settlement:** concurrent compaction, `/reset` Rule A, and handover racing `settleContinuationNotice` / `completeSessionDeliveryEntry` serialized by `BEGIN IMMEDIATE` in `openclaw-state.sqlite` (fixes C11 F2).
- **(e) `/reset` Rule A & genuine handover:** Rule A scrubs unadmitted claim + fences paused claimant + survives restart while held; handover refuses new occupant while preserving recoverable payload for original owner.
- **(f) Unproved link & crash-mid-rotation:** missing edge retains obligation recoverably (`held_unproved`, payload intact, never `failed_receipt`).
- **(g) Rejected `persistChainState`:** rolled-back child never leaves `status = 'succeeded'`, `handoff.target = 'subagent_runs'`, or `dispatched: 1` (fixes C11 F3).
- **(h) Post-commit payload transfer failure:** failed file rewrite leaves durable `continuation_payload_transfers` row; restart/next-release replays transfer and unlinks cleanly on final holder release (fixes C11 F5).
