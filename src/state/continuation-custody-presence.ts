import path from "node:path";
import { threadId } from "node:worker_threads";
import { resolveStateDir } from "../config/state-dir.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { exchangeSqliteDatabaseAdmission } from "../infra/sqlite-database-admission-context.js";
import {
  isSqliteDatabaseAdmissionFactCurrent,
  type Admission,
} from "../infra/sqlite-database-admission-record.js";
import {
  canShareSqliteDatabaseAdmissions,
  peekSqliteDatabaseAdmissionRecordForPath,
  publishSqliteDatabaseGuardedFact,
  readSqliteDatabaseAdmissionRecord,
  retainSqliteDatabaseAdmissionForPath,
} from "../infra/sqlite-database-admission.js";
import {
  scanSqliteDatabaseFactsConsistently,
  type SqliteConsistentScanPlan,
  type SqliteConsistentScanResult,
} from "../infra/sqlite-database-consistent-scan.js";
import {
  bumpSqliteDatabaseGuardedEpoch,
  enterSqliteDatabaseGuardedWrite,
  invalidateSqliteDatabaseGuard,
  isSqliteDatabaseGuardedFactValue,
  leaveSqliteDatabaseGuardedWrite,
  readSqliteDatabaseGuardedWriterDepth,
  requestSqliteDatabaseGuardReload,
} from "../infra/sqlite-database-guard.js";
import {
  hasSqlitePostCommitScope,
  readSqliteRootTransactionScope,
  stageSqliteRootTransactionState,
  stageSqliteTransactionState,
  type SqliteRootTransactionScope,
} from "../infra/sqlite-post-commit.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { ContinuationCustodyWriterId } from "./continuation-custody-writers.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";

export const CONTINUATION_CUSTODY_SNAPSHOT_KEY = {
  name: "continuation.custody-presence",
  schemaDependent: true,
  writer: "host",
} as const;

export const CONTINUATION_CUSTODY_ROSTER_KEY = {
  name: "continuation.custody-roster",
  schemaDependent: false,
  writer: "host",
} as const;

export type ContinuationCustodyBinding = {
  stateRoot: string;
  ownerId: string;
  agentId: string;
  location: string;
  identity: string;
  generationId: string;
};

export type ContinuationCustodySnapshot = {
  binding: ContinuationCustodyBinding;
  openAdoptionSessions: ReadonlySet<string>;
  adoptedTurnRunIds: ReadonlySet<string>;
  liveInventoryTurnRunIds: ReadonlySet<string>;
};

export type ContinuationCustodyRosterBinding = {
  stateRoot: string;
  ownerId: string;
  stateDbIdentity: string;
  stateDbGenerationId: string;
};

export type ContinuationCustodyRoster = {
  binding: ContinuationCustodyRosterBinding;
  agents: ReadonlyMap<string, { location: string; engine: "sqlite" | "postgres" }>;
};

export type ContinuationCustodyRefusalReason =
  | "writer_in_flight"
  | "stale_epoch"
  | "epoch_exhausted"
  | "not_loaded"
  | "roster_unknown"
  | "root_not_admitted"
  | "owner_unknown"
  | "agent_disagreement"
  | "scan_unstable"
  | "open_work_unadmitted";

export type ContinuationCustodyPresenceHint = {
  agentId?: string;
  sessionKey?: string;
  turnRunId?: string;
  sessionAgentId?: string;
  env?: NodeJS.ProcessEnv;
};

export type ContinuationCustodyVerdict =
  | { verdict: "absent" }
  | { verdict: "present"; agentId: string }
  | { verdict: "unknown"; reason: ContinuationCustodyRefusalReason; agentId?: string };

export type ContinuationCustodyOpenWork = ReadonlyArray<{ relation: string; count: number }>;

/**
 * What a gated process publishes for a store (or the roster) whose complete read found open work
 * (design §16.2, D15): no keys, so every check covering it refuses `open_work_unadmitted`.
 */
export type ContinuationCustodyBlocked = {
  binding: ContinuationCustodyBinding | ContinuationCustodyRosterBinding;
  blocked: "open_work_unadmitted";
  openWork: ContinuationCustodyOpenWork;
};

export function readContinuationCustodyBlocked(
  value: unknown,
): ContinuationCustodyBlocked | undefined {
  return value &&
    typeof value === "object" &&
    "binding" in value &&
    "blocked" in value &&
    value.blocked === "open_work_unadmitted"
    ? (value as ContinuationCustodyBlocked)
    : undefined;
}

export type ContinuationCustodyKeys = {
  sessions?: ReadonlyArray<readonly [agentId: string, sessionKey: string]>;
  turns?: readonly string[];
  liveInventoryTurns?: readonly string[];
};

export type ContinuationCustodyWriteRefusal =
  | "continuation_engine_gated"
  | "not_admitted"
  | "no_transaction_scope"
  | "owner_unknown";

export class ContinuationCustodyWriteRefusedError extends Error {
  readonly reason: ContinuationCustodyWriteRefusal;
  readonly writer: ContinuationCustodyWriterId;

  constructor(writer: ContinuationCustodyWriterId, reason: ContinuationCustodyWriteRefusal) {
    super(`Continuation custody write refused: ${reason}`);
    this.name = "ContinuationCustodyWriteRefusedError";
    this.writer = writer;
    this.reason = reason;
  }
}

export function continuationCustodySessionKey(agentId: string, sessionKey: string): string {
  return `${normalizeAgentId(agentId)}\0${sessionKey}`;
}

type CustodyKeySets = {
  sessions: Set<string>;
  turns: Set<string>;
  liveInventoryTurns: Set<string>;
};

const emptyKeySets = (): CustodyKeySets => ({
  sessions: new Set(),
  turns: new Set(),
  liveInventoryTurns: new Set(),
});

export type ContinuationCustodyOwnerBinding = {
  stateRoot: string;
  stateDbPath: string;
  ownerId: string;
  currentOwnerId: () => string | undefined;
};

type TransactionCustody = {
  record: Admission;
  db: EngineConnection;
  bracket?: { openedAtEpoch: number; settled: boolean };
  pending: CustodyKeySets;
  removed: CustodyKeySets;
};

const custody = resolveGlobalSingleton(Symbol.for("openclaw.continuationCustodyPresence"), () => ({
  owner: undefined as ContinuationCustodyOwnerBinding | undefined,
  gated: false,
  requestLoad: undefined as ((record: Admission) => void) | undefined,
  rosterPublished: undefined as ((roster: ContinuationCustodyRoster) => void) | undefined,
  transactions: new WeakMap<SqliteRootTransactionScope, Map<Admission, TransactionCustody>>(),
  openBrackets: new Map<Admission, TransactionCustody>(),
  openUnscoped: new Map<Admission, number>(),
  refusals: new Map<string, number>(),
  scans: { checks: 0, retries: 0 },
}));

export function bindContinuationCustodyOwner(
  binding: ContinuationCustodyOwnerBinding | undefined,
  requestLoad?: (record: Admission) => void,
  rosterPublished?: (roster: ContinuationCustodyRoster) => void,
): void {
  custody.owner = binding;
  custody.requestLoad = requestLoad;
  custody.rosterPublished = rosterPublished;
}

export function readContinuationCustodyOwner(): ContinuationCustodyOwnerBinding | undefined {
  return custody.owner;
}

export function setContinuationCustodyEngineGate(gated: boolean): void {
  custody.gated = gated;
}

export function readContinuationCustodyRefusalCounts(): {
  refusals: Record<string, number>;
  checks: number;
  retries: number;
} {
  return {
    refusals: Object.fromEntries(custody.refusals),
    checks: custody.scans.checks,
    retries: custody.scans.retries,
  };
}

function countRefusal(reason: string): void {
  custody.refusals.set(reason, (custody.refusals.get(reason) ?? 0) + 1);
}

function isOwnerCurrent(): boolean {
  const owner = custody.owner;
  return owner !== undefined && owner.currentOwnerId() === owner.ownerId;
}

export function readContinuationCustodySnapshot(
  value: unknown,
): ContinuationCustodySnapshot | undefined {
  if (!value || typeof value !== "object" || !("binding" in value)) {
    return undefined;
  }
  const snapshot = value as Partial<ContinuationCustodySnapshot>;
  return snapshot.openAdoptionSessions instanceof Set &&
    snapshot.adoptedTurnRunIds instanceof Set &&
    snapshot.liveInventoryTurnRunIds instanceof Set
    ? (snapshot as ContinuationCustodySnapshot)
    : undefined;
}

export function readContinuationCustodyRoster(
  value: unknown,
): ContinuationCustodyRoster | undefined {
  if (!value || typeof value !== "object" || !("binding" in value) || !("agents" in value)) {
    return undefined;
  }
  return value.agents instanceof Map ? (value as ContinuationCustodyRoster) : undefined;
}

type EntryChecks = { agentId: string; turn?: string; sessionAgents: Set<string> };

function sameBinding(a: ContinuationCustodyBinding, b: ContinuationCustodyBinding): boolean {
  return (
    a.stateRoot === b.stateRoot &&
    a.ownerId === b.ownerId &&
    a.agentId === b.agentId &&
    a.location === b.location &&
    a.identity === b.identity &&
    a.generationId === b.generationId
  );
}

function hasPending(pending: CustodyKeySets | undefined, checks: EntryChecks, sessionKey?: string) {
  if (!pending) {
    return false;
  }
  if (
    checks.turn &&
    (pending.turns.has(checks.turn) || pending.liveInventoryTurns.has(checks.turn))
  ) {
    return true;
  }
  if (sessionKey) {
    for (const agentId of checks.sessionAgents) {
      if (pending.sessions.has(continuationCustodySessionKey(agentId, sessionKey))) {
        return true;
      }
    }
  }
  return false;
}

function snapshotHas(
  snapshot: ContinuationCustodySnapshot,
  checks: EntryChecks,
  sessionKey?: string,
) {
  if (
    checks.turn &&
    (snapshot.adoptedTurnRunIds.has(checks.turn) ||
      snapshot.liveInventoryTurnRunIds.has(checks.turn))
  ) {
    return true;
  }
  if (sessionKey) {
    for (const agentId of checks.sessionAgents) {
      if (snapshot.openAdoptionSessions.has(continuationCustodySessionKey(agentId, sessionKey))) {
        return true;
      }
    }
  }
  return false;
}

type SessionAgents = { all: true } | { all: false; agents: Set<string> };

function sessionAgentsFor(
  hint: ContinuationCustodyPresenceHint,
): SessionAgents | "agent_disagreement" {
  if (!hint.sessionKey) {
    return { all: false, agents: new Set() };
  }
  if (!hint.agentId) {
    return { all: true };
  }
  const hinted = normalizeAgentId(hint.agentId);
  const parsed = parseAgentSessionKey(hint.sessionKey);
  const keyAgent = parsed ? normalizeAgentId(parsed.agentId) : undefined;
  const declared = hint.sessionAgentId ? normalizeAgentId(hint.sessionAgentId) : undefined;
  if (declared !== undefined) {
    if (keyAgent !== undefined && declared !== keyAgent) {
      return "agent_disagreement";
    }
    return { all: false, agents: new Set([hinted, declared]) };
  }
  if (keyAgent === undefined || keyAgent === hinted) {
    return { all: false, agents: new Set([hinted]) };
  }
  return "agent_disagreement";
}

export type ContinuationCustodyPendingKeys = CustodyKeySets;

export type ContinuationCustodyScan = {
  plan: SqliteConsistentScanPlan<
    string,
    ContinuationCustodyRefusalReason,
    ContinuationCustodyPendingKeys
  >;
  finish(
    result: SqliteConsistentScanResult<string, ContinuationCustodyRefusalReason>,
  ): ContinuationCustodyVerdict;
};

export function prepareContinuationCustodyScan(
  hint: ContinuationCustodyPresenceHint | undefined,
): ContinuationCustodyScan | ContinuationCustodyVerdict {
  if (!hint || (!hint.sessionKey && !hint.turnRunId)) {
    return { verdict: "absent" };
  }
  custody.scans.checks++;
  const sessionAgents = sessionAgentsFor(hint);
  if (sessionAgents === "agent_disagreement") {
    countRefusal("agent_disagreement");
    return { verdict: "unknown", reason: "agent_disagreement" };
  }
  const env = hint.env ?? process.env;
  const stateRoot = resolveStateDir(env);
  const stateDbPath = resolveOpenClawStateSqlitePath(env);
  const checksByLocation = new Map<string, EntryChecks>();
  let rosterOwner: string | undefined;
  const plan: ContinuationCustodyScan["plan"] = {
    root: { location: stateDbPath, factName: CONTINUATION_CUSTODY_ROSTER_KEY.name, role: "roster" },
    coverage(payload) {
      checksByLocation.clear();
      const roster = readContinuationCustodyRoster(payload);
      if (!roster) {
        return { unknown: "roster_unknown" };
      }
      rosterOwner = roster.binding.ownerId;
      for (const [agentId, store] of roster.agents) {
        const sessionAgentsHere = new Set<string>();
        if (sessionAgents.all || sessionAgents.agents.has(agentId)) {
          if (hint.sessionKey) {
            sessionAgentsHere.add(agentId);
          }
        }
        if (!hint.turnRunId && sessionAgentsHere.size === 0) {
          continue;
        }
        const existing = checksByLocation.get(store.location);
        if (existing) {
          for (const candidate of sessionAgentsHere) {
            existing.sessionAgents.add(candidate);
          }
          continue;
        }
        checksByLocation.set(store.location, {
          agentId,
          turn: hint.turnRunId,
          sessionAgents: sessionAgentsHere,
        });
      }
      return [...checksByLocation].map(([location, checks]) => ({
        location,
        factName: CONTINUATION_CUSTODY_SNAPSHOT_KEY.name,
        role: checks.agentId,
      }));
    },
    validate(entry, payload, record) {
      if (entry.role === "roster") {
        const roster =
          readContinuationCustodyRoster(payload) ?? readContinuationCustodyBlocked(payload);
        if (
          !roster ||
          !("stateDbIdentity" in roster.binding) ||
          roster.binding.stateRoot !== stateRoot ||
          roster.binding.stateDbIdentity !== record.identity ||
          roster.binding.stateDbGenerationId !== record.generationId
        ) {
          return "roster_unknown";
        }
        if (
          threadId === 0 &&
          (!isOwnerCurrent() || custody.owner?.ownerId !== roster.binding.ownerId)
        ) {
          return "owner_unknown";
        }
        return "blocked" in roster ? "open_work_unadmitted" : undefined;
      }
      const blocked = readContinuationCustodyBlocked(payload);
      if (blocked) {
        return blocked.binding.ownerId === rosterOwner &&
          "agentId" in blocked.binding &&
          blocked.binding.location === entry.location &&
          blocked.binding.identity === record.identity &&
          blocked.binding.generationId === record.generationId
          ? "open_work_unadmitted"
          : "not_loaded";
      }
      const snapshot = readContinuationCustodySnapshot(payload);
      if (!snapshot) {
        return "not_loaded";
      }
      if (snapshot.binding.ownerId !== rosterOwner) {
        return "owner_unknown";
      }
      return sameBinding(snapshot.binding, {
        stateRoot,
        ownerId: snapshot.binding.ownerId,
        agentId: entry.role,
        location: entry.location,
        identity: record.identity,
        generationId: record.generationId,
      })
        ? undefined
        : "not_loaded";
    },
    evaluate(entry, payload, pending) {
      const checks = checksByLocation.get(entry.location);
      const snapshot = readContinuationCustodySnapshot(payload);
      return checks !== undefined &&
        ((snapshot !== undefined && snapshotHas(snapshot, checks, hint.sessionKey)) ||
          hasPending(pending, checks, hint.sessionKey))
        ? "present"
        : "absent";
    },
    ownBracket(record) {
      const open = custody.openBrackets.get(record);
      const unscoped = (custody.openUnscoped.get(record) ?? 0) > 0;
      if (unscoped) {
        return { openedAtEpoch: -1, unscoped: true };
      }
      if (!open?.bracket || open.bracket.settled) {
        return undefined;
      }
      return { openedAtEpoch: open.bracket.openedAtEpoch, unscoped: false, pending: open.pending };
    },
  };
  return {
    plan,
    finish(result) {
      if (result.attempts > 1) {
        custody.scans.retries += result.attempts - 1;
      }
      if (result.verdict === "absent") {
        return { verdict: "absent" };
      }
      if (result.verdict === "present") {
        countRefusal("present");
        return { verdict: "present", agentId: result.entry.role };
      }
      const isRoot = result.entry?.role === "roster";
      const reason: ContinuationCustodyRefusalReason =
        isRoot && threadId === 0 && custody.owner?.stateRoot !== stateRoot
          ? "root_not_admitted"
          : result.reason === "no_record"
            ? isRoot
              ? "root_not_admitted"
              : "not_loaded"
            : result.reason === "not_loaded" && isRoot
              ? "roster_unknown"
              : result.reason;
      countRefusal(reason);
      if (threadId === 0 && result.entry) {
        const record = peekSqliteDatabaseAdmissionRecordForPath(result.entry.location);
        if (record) {
          custody.requestLoad?.(record);
        }
      }
      return { verdict: "unknown", reason, agentId: isRoot ? undefined : result.entry?.role };
    },
  };
}

function rosterOnRecord(record: Admission | undefined): ContinuationCustodyRoster | undefined {
  const value = record?.facts.get(CONTINUATION_CUSTODY_ROSTER_KEY.name)?.value;
  return isSqliteDatabaseGuardedFactValue(value)
    ? readContinuationCustodyRoster(value.payload)
    : undefined;
}

/**
 * The admission exchange a worker reader runs before its work: the state record and every store
 * the roster names arrive with the host's current facts. Without it the worker keeps refusing on
 * any fact the host has since superseded. Returns false when this thread cannot exchange.
 */
export function exchangeContinuationCustodyAdmissions(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (threadId === 0) {
    return true;
  }
  if (!canShareSqliteDatabaseAdmissions()) {
    return false;
  }
  const stateDbPath = resolveOpenClawStateSqlitePath(env);
  exchangeSqliteDatabaseAdmission(stateDbPath);
  const roster = rosterOnRecord(peekSqliteDatabaseAdmissionRecordForPath(stateDbPath));
  if (!roster) {
    return false;
  }
  for (const store of roster.agents.values()) {
    exchangeSqliteDatabaseAdmission(store.location);
  }
  return true;
}

export function evaluateContinuationCustodyPresence(
  hint: ContinuationCustodyPresenceHint | undefined,
): ContinuationCustodyVerdict {
  const scan = prepareContinuationCustodyScan(hint);
  return "plan" in scan ? scan.finish(scanSqliteDatabaseFactsConsistently(scan.plan)) : scan;
}

function transactionCustody(
  db: EngineConnection,
  writer: ContinuationCustodyWriterId,
  record: Admission,
): TransactionCustody {
  const scope = readSqliteRootTransactionScope(db);
  if (!scope) {
    throw new ContinuationCustodyWriteRefusedError(writer, "no_transaction_scope");
  }
  let byRecord = custody.transactions.get(scope);
  if (!byRecord) {
    byRecord = new Map();
    custody.transactions.set(scope, byRecord);
  }
  let state = byRecord.get(record);
  if (state) {
    return state;
  }
  state = { record, db, pending: emptyKeySets(), removed: emptyKeySets() };
  const created = state;
  byRecord.set(record, created);
  stageSqliteRootTransactionState(db, {
    commit: () => settleCommitted(created),
    rollback: () => settleRolledBack(created),
    unknown: () => settleUnknown(created),
  });
  return created;
}

function admitWriter(db: EngineConnection, writer: ContinuationCustodyWriterId): Admission {
  const record = readSqliteDatabaseAdmissionRecord(db);
  if (custody.gated) {
    if (record) {
      invalidateSqliteDatabaseGuard(record, "gated-write");
    }
    throw new ContinuationCustodyWriteRefusedError(writer, "continuation_engine_gated");
  }
  if (isPostgresSqlConnection(db) || !record) {
    throw new ContinuationCustodyWriteRefusedError(writer, "not_admitted");
  }
  if (!hasSqlitePostCommitScope(db) || !readSqliteRootTransactionScope(db)) {
    throw new ContinuationCustodyWriteRefusedError(writer, "no_transaction_scope");
  }
  if (threadId === 0 ? !isOwnerCurrent() : !hasWorkerLease(record)) {
    throw new ContinuationCustodyWriteRefusedError(writer, "owner_unknown");
  }
  return record;
}

const workerLeaseProbe = resolveGlobalSingleton(
  Symbol.for("openclaw.continuationCustodyWorkerLease"),
  () => ({ probe: undefined as ((location: string) => boolean) | undefined }),
);

export function bindContinuationCustodyWorkerLeaseProbe(
  probe: (location: string) => boolean,
): void {
  workerLeaseProbe.probe = probe;
}

function hasWorkerLease(record: Admission): boolean {
  return canShareSqliteDatabaseAdmissions() && workerLeaseProbe.probe?.(record.location) === true;
}

function stageKeys(db: EngineConnection, target: CustodyKeySets, keys: ContinuationCustodyKeys) {
  const added = emptyKeySets();
  const add = (set: Set<string>, delta: Set<string>, key: string) => {
    if (!set.has(key)) {
      set.add(key);
      delta.add(key);
    }
  };
  stageSqliteTransactionState(db, {
    stage: () => {
      for (const [agentId, sessionKey] of keys.sessions ?? []) {
        add(target.sessions, added.sessions, continuationCustodySessionKey(agentId, sessionKey));
      }
      for (const turn of keys.turns ?? []) {
        add(target.turns, added.turns, turn);
      }
      for (const turn of keys.liveInventoryTurns ?? []) {
        add(target.liveInventoryTurns, added.liveInventoryTurns, turn);
      }
    },
    commit: () => {},
    rollback: () => {
      for (const key of added.sessions) {
        target.sessions.delete(key);
      }
      for (const key of added.turns) {
        target.turns.delete(key);
      }
      for (const key of added.liveInventoryTurns) {
        target.liveInventoryTurns.delete(key);
      }
    },
  });
}

export function openContinuationCustodyAddition(
  db: EngineConnection,
  writer: ContinuationCustodyWriterId,
  keys: ContinuationCustodyKeys,
): void {
  const record = admitWriter(db, writer);
  const state = transactionCustody(db, writer, record);
  if (!state.bracket) {
    if (!enterSqliteDatabaseGuardedWrite(record)) {
      throw new ContinuationCustodyWriteRefusedError(writer, "not_admitted");
    }
    state.bracket = { openedAtEpoch: bumpSqliteDatabaseGuardedEpoch(record), settled: false };
    custody.openBrackets.set(record, state);
  }
  stageKeys(db, state.pending, keys);
}

export function openContinuationCustodyUnscopedBracket(record: Admission): () => void {
  const entered = enterSqliteDatabaseGuardedWrite(record);
  bumpSqliteDatabaseGuardedEpoch(record);
  custody.openUnscoped.set(record, (custody.openUnscoped.get(record) ?? 0) + 1);
  let settled = false;
  return () => {
    if (settled) {
      return;
    }
    settled = true;
    const remaining = (custody.openUnscoped.get(record) ?? 1) - 1;
    if (remaining > 0) {
      custody.openUnscoped.set(record, remaining);
    } else {
      custody.openUnscoped.delete(record);
    }
    if (entered) {
      leaveSqliteDatabaseGuardedWrite(record);
    }
    invalidateSqliteDatabaseGuard(record, "unscoped-write");
  };
}

type RosterTransaction = {
  record: Admission;
  openedAtEpoch: number;
  added: Map<string, string>;
};

const rosterAdditions = new WeakMap<
  SqliteRootTransactionScope,
  Map<Admission, RosterTransaction>
>();

function heldRoster(
  record: Admission,
): { roster: ContinuationCustodyRoster; epoch: number } | undefined {
  const fact = record.facts.get(CONTINUATION_CUSTODY_ROSTER_KEY.name);
  if (!fact || !isSqliteDatabaseAdmissionFactCurrent(record, fact)) {
    return undefined;
  }
  const value = fact.value;
  if (!isSqliteDatabaseGuardedFactValue(value)) {
    return undefined;
  }
  const roster = readContinuationCustodyRoster(value.payload);
  return roster ? { roster, epoch: value.guardedEpoch } : undefined;
}

function rosterWith(
  roster: ContinuationCustodyRoster,
  added: ReadonlyMap<string, string>,
): ContinuationCustodyRoster | undefined {
  const agents = new Map(roster.agents);
  for (const [location, agentId] of added) {
    const current = agents.get(agentId);
    if (current && current.location !== location) {
      return undefined;
    }
    agents.set(agentId, { location, engine: "sqlite" });
  }
  return { binding: roster.binding, agents };
}

function settleRosterAddition(state: RosterTransaction, committed: boolean): void {
  try {
    const held = heldRoster(state.record);
    const next =
      held && held.epoch === state.openedAtEpoch
        ? committed
          ? rosterWith(held.roster, state.added)
          : held.roster
        : undefined;
    const published =
      next !== undefined &&
      publishSqliteDatabaseGuardedFact(state.record, CONTINUATION_CUSTODY_ROSTER_KEY, next, {
        expectedEpoch: state.openedAtEpoch + 1,
        advance: true,
        ownGuardedWrites: readSqliteDatabaseGuardedWriterDepth(state.record),
        ownerCurrent: isOwnerCurrent(),
      }) !== undefined;
    if (!published) {
      invalidateSqliteDatabaseGuard(state.record, "writer-unknown");
    } else if (committed && state.added.size > 0) {
      custody.rosterPublished?.(next);
    }
  } finally {
    leaveSqliteDatabaseGuardedWrite(state.record);
  }
}

/**
 * Brackets one agent-store registration on the state record (§5.3, §6.2). At the outermost
 * commit the host publishes the held roster plus the registered store; any other outcome
 * end-bumps and reloads.
 */
export function openContinuationCustodyRosterAddition(
  db: EngineConnection,
  entry: { agentId: string; storedPath: string },
): void {
  const owner = custody.owner;
  const record = readSqliteDatabaseAdmissionRecord(db);
  const scope = readSqliteRootTransactionScope(db);
  if (!owner || !record || !scope || threadId !== 0) {
    openContinuationCustodyRosterBracket(db);
    return;
  }
  let byRecord = rosterAdditions.get(scope);
  if (!byRecord) {
    byRecord = new Map();
    rosterAdditions.set(scope, byRecord);
  }
  let state = byRecord.get(record);
  if (!state) {
    if (!enterSqliteDatabaseGuardedWrite(record)) {
      openContinuationCustodyRosterBracket(db);
      return;
    }
    const created: RosterTransaction = {
      record,
      openedAtEpoch: bumpSqliteDatabaseGuardedEpoch(record),
      added: new Map(),
    };
    state = created;
    byRecord.set(record, created);
    stageSqliteRootTransactionState(db, {
      commit: () => settleRosterAddition(created, true),
      rollback: () => settleRosterAddition(created, false),
      unknown: () => {
        try {
          invalidateSqliteDatabaseGuard(created.record, "writer-unknown");
        } finally {
          leaveSqliteDatabaseGuardedWrite(created.record);
        }
      },
    });
  }
  const added = state.added;
  const location = path.isAbsolute(entry.storedPath)
    ? path.resolve(entry.storedPath)
    : path.resolve(owner.stateRoot, entry.storedPath);
  const before = added.get(location);
  stageSqliteTransactionState(db, {
    stage: () => {
      added.set(location, entry.agentId);
    },
    commit: () => {},
    rollback: () => {
      if (before === undefined) {
        added.delete(location);
      } else {
        added.set(location, before);
      }
    },
  });
}

/**
 * Opens the unscoped bracket a maintenance write holds on an agent store (§6.5, D12). The caller
 * binds the returned settle to the mutation's lifetime; every settlement end-bumps and reloads.
 */
export function openContinuationCustodyMaintenanceBracket(pathname: string): () => void {
  const retained = retainSqliteDatabaseAdmissionForPath(pathname);
  const record = retained ? peekSqliteDatabaseAdmissionRecordForPath(retained.location) : undefined;
  if (!record) {
    retained?.release();
    return () => {};
  }
  const settle = openContinuationCustodyUnscopedBracket(record);
  return () => {
    try {
      settle();
    } finally {
      retained?.release();
    }
  };
}

const rosterBrackets = new WeakMap<SqliteRootTransactionScope, Set<Admission>>();

export function openContinuationCustodyRosterBracket(db: EngineConnection): void {
  const record = readSqliteDatabaseAdmissionRecord(db);
  if (!record) {
    return;
  }
  const scope = readSqliteRootTransactionScope(db);
  if (!scope) {
    invalidateSqliteDatabaseGuard(record, "unscoped-write");
    return;
  }
  let open = rosterBrackets.get(scope);
  if (!open) {
    open = new Set();
    rosterBrackets.set(scope, open);
  }
  if (open.has(record)) {
    return;
  }
  open.add(record);
  const settle = openContinuationCustodyUnscopedBracket(record);
  stageSqliteRootTransactionState(db, { commit: settle, rollback: settle, unknown: settle });
}

export function proveContinuationCustodyRemoval(
  db: EngineConnection,
  writer: ContinuationCustodyWriterId,
  removed: ContinuationCustodyKeys,
): void {
  const record = readSqliteDatabaseAdmissionRecord(db);
  if (!record || isPostgresSqlConnection(db) || !readSqliteRootTransactionScope(db)) {
    return;
  }
  const proven: ContinuationCustodyKeys = {
    sessions: (removed.sessions ?? []).filter(
      ([agentId, sessionKey]) =>
        db
          .prepare(
            `SELECT 1 FROM agent_delivery_adoptions
             WHERE agent_id = ? AND session_key = ?
               AND dispatch_state IN ('not_sent', 'uncertain')
             LIMIT 1`,
          )
          .get(agentId, sessionKey) === undefined,
    ),
    turns: (removed.turns ?? []).filter(
      (turn) =>
        db
          .prepare(`SELECT 1 FROM agent_delivery_adoptions WHERE execution_turn_run_id = ? LIMIT 1`)
          .get(turn) === undefined,
    ),
    liveInventoryTurns: (removed.liveInventoryTurns ?? []).filter(
      (turn) =>
        db
          .prepare(
            `SELECT 1 FROM agent_turn_effect_inventory WHERE turn_run_id = ? AND sealed = 0 LIMIT 1`,
          )
          .get(turn) === undefined,
    ),
  };
  stageKeys(db, transactionCustody(db, writer, record).removed, proven);
}

function heldSnapshot(
  record: Admission,
): { snapshot: ContinuationCustodySnapshot; epoch: number } | undefined {
  const fact = record.facts.get(CONTINUATION_CUSTODY_SNAPSHOT_KEY.name);
  if (!fact || !isSqliteDatabaseAdmissionFactCurrent(record, fact)) {
    return undefined;
  }
  const value = fact.value;
  if (!isSqliteDatabaseGuardedFactValue(value)) {
    return undefined;
  }
  const snapshot = readContinuationCustodySnapshot(value.payload);
  return snapshot ? { snapshot, epoch: value.guardedEpoch } : undefined;
}

function applyKeys(
  snapshot: ContinuationCustodySnapshot,
  added: CustodyKeySets,
  removed: CustodyKeySets,
): ContinuationCustodySnapshot {
  const merge = (base: ReadonlySet<string>, plus: Set<string>, minus: Set<string>) => {
    const next = new Set(base);
    for (const key of minus) {
      next.delete(key);
    }
    for (const key of plus) {
      next.add(key);
    }
    return next;
  };
  return {
    binding: snapshot.binding,
    openAdoptionSessions: merge(snapshot.openAdoptionSessions, added.sessions, removed.sessions),
    adoptedTurnRunIds: merge(snapshot.adoptedTurnRunIds, added.turns, removed.turns),
    liveInventoryTurnRunIds: merge(
      snapshot.liveInventoryTurnRunIds,
      added.liveInventoryTurns,
      removed.liveInventoryTurns,
    ),
  };
}

function releaseBracket(state: TransactionCustody): void {
  if (!state.bracket || state.bracket.settled) {
    return;
  }
  state.bracket.settled = true;
  if (custody.openBrackets.get(state.record) === state) {
    custody.openBrackets.delete(state.record);
  }
  leaveSqliteDatabaseGuardedWrite(state.record);
}

function republishOrInvalidate(
  state: TransactionCustody,
  build: (snapshot: ContinuationCustodySnapshot) => ContinuationCustodySnapshot,
): void {
  const bracket = state.bracket!;
  const held = threadId === 0 ? heldSnapshot(state.record) : undefined;
  const published =
    held !== undefined &&
    held.epoch === bracket.openedAtEpoch &&
    publishSqliteDatabaseGuardedFact(
      state.record,
      CONTINUATION_CUSTODY_SNAPSHOT_KEY,
      build(held.snapshot),
      {
        expectedEpoch: bracket.openedAtEpoch + 1,
        advance: true,
        ownGuardedWrites: readSqliteDatabaseGuardedWriterDepth(state.record),
        ownerCurrent: isOwnerCurrent(),
      },
    ) !== undefined;
  if (!published) {
    invalidateSqliteDatabaseGuard(state.record, "writer-unknown");
  }
}

function settleCommitted(state: TransactionCustody): void {
  try {
    if (state.bracket) {
      republishOrInvalidate(state, (snapshot) => applyKeys(snapshot, state.pending, state.removed));
      return;
    }
    if (threadId !== 0) {
      requestSqliteDatabaseGuardReload(state.record);
      return;
    }
    const held = heldSnapshot(state.record);
    if (held) {
      publishSqliteDatabaseGuardedFact(
        state.record,
        CONTINUATION_CUSTODY_SNAPSHOT_KEY,
        applyKeys(held.snapshot, emptyKeySets(), state.removed),
        {
          expectedEpoch: held.epoch,
          advance: true,
          ownGuardedWrites: 0,
          ownerCurrent: isOwnerCurrent(),
        },
      );
    }
  } finally {
    releaseBracket(state);
  }
}

function settleRolledBack(state: TransactionCustody): void {
  try {
    if (state.bracket) {
      republishOrInvalidate(state, (snapshot) => snapshot);
    }
  } finally {
    releaseBracket(state);
  }
}

function settleUnknown(state: TransactionCustody): void {
  try {
    if (state.bracket) {
      invalidateSqliteDatabaseGuard(state.record, "writer-unknown");
    }
  } finally {
    releaseBracket(state);
  }
}
