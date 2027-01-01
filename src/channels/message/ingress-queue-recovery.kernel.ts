import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  bindPluginStateEntry,
  deletePluginStateEntry,
  getPluginStateKysely,
  selectPluginStateEntriesInKeyRange,
  selectPluginStateEntry,
  upsertPluginStateEntry,
} from "../../plugin-state/plugin-state-store.kernel.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import {
  ABANDONED_INGRESS_CLAIM,
  INGRESS_RECOVERY_CAUSE_UNKNOWN,
  ISOLATED_INGRESS_REPLAY_OWNER_SUFFIX,
} from "./ingress-queue.codec.js";
import type { ChannelIngressRecovery, ChannelIngressRow } from "./ingress-queue.types.js";

const RECOVERY_SCOPE = {
  pluginId: "core:channel-ingress-recovery",
  namespace: "@retained.ingress-recovery.v1",
} as const;
const RECOVERY_VERSION = 1;
const RECOVERY_SWEEP_PAGE_SIZE = 500;

export const INGRESS_PRUNE_EXEMPT_REASONS = [
  ABANDONED_INGRESS_CLAIM,
  INGRESS_RECOVERY_CAUSE_UNKNOWN,
] as const;

export type IngressRecoveryState = ChannelIngressRecovery & {
  startedBeforeClaim: ChannelIngressRecovery["started"];
  preparingMarked: boolean;
};

const ORDINARY_RECOVERY: IngressRecoveryState = {
  phase: "preparing",
  needsIsolation: false,
  attemptIsolated: false,
  started: "never",
  delayedReplay: false,
  startedBeforeClaim: "never",
  preparingMarked: false,
};

function recoveryKey(queueName: string, id: string): string {
  return JSON.stringify([queueName, id.toWellFormed()]);
}

function recoveryKeyRange(queueName: string) {
  const prefix = `[${JSON.stringify(queueName)}`;
  return { keyStartInclusive: `${prefix},`, keyEndExclusive: `${prefix}-` };
}

function recoveryEventId(key: string): string {
  const parsed: unknown = JSON.parse(key);
  if (!Array.isArray(parsed) || typeof parsed[1] !== "string") {
    throw new Error("Invalid channel ingress recovery key");
  }
  return parsed[1];
}

function recoveryBinding(row: ChannelIngressRow) {
  return {
    status: row.status,
    claimToken: row.status === "claimed" ? row.claim_token : null,
    attempts: row.attempts,
    receivedAt: row.received_at,
    updatedAt: row.status === "claimed" ? null : row.updated_at,
  };
}

function isStarted(value: unknown): value is ChannelIngressRecovery["started"] {
  return value === "never" || value === "unknown";
}

function decodeRecovery(
  valueJson: string,
  row: ChannelIngressRow,
): IngressRecoveryState | undefined {
  let value: unknown;
  try {
    value = JSON.parse(valueJson);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || value.version !== RECOVERY_VERSION || !isRecord(value.row)) {
    return undefined;
  }
  const bound = value.row;
  if (!Object.entries(recoveryBinding(row)).every(([key, expected]) => bound[key] === expected)) {
    return undefined;
  }
  const {
    phase,
    needsIsolation,
    attemptIsolated,
    started,
    delayedReplay,
    startedBeforeClaim,
    preparingMarked,
  } = value;
  if (
    (phase !== "preparing" && phase !== "waiting") ||
    typeof needsIsolation !== "boolean" ||
    typeof attemptIsolated !== "boolean" ||
    typeof delayedReplay !== "boolean" ||
    typeof preparingMarked !== "boolean" ||
    !isStarted(started) ||
    !isStarted(startedBeforeClaim)
  ) {
    return undefined;
  }
  return {
    phase,
    needsIsolation,
    attemptIsolated,
    started,
    delayedReplay,
    startedBeforeClaim,
    preparingMarked,
  };
}

function resolveRecovery(
  row: ChannelIngressRow,
  valueJson: string | undefined,
): IngressRecoveryState | undefined {
  const marked =
    row.status === "failed"
      ? row.failed_reason === INGRESS_RECOVERY_CAUSE_UNKNOWN
      : row.last_error === ABANDONED_INGRESS_CLAIM;
  const state = valueJson === undefined ? undefined : decodeRecovery(valueJson, row);
  if (state) {
    return marked && row.status !== "failed" ? { ...state, needsIsolation: true } : state;
  }
  if (valueJson === undefined && !marked) {
    return undefined;
  }
  return {
    phase: "preparing",
    needsIsolation: true,
    attemptIsolated:
      row.status === "claimed" && isIsolatedIngressOwner(row.claim_owner ?? "", undefined),
    started: "unknown",
    delayedReplay: false,
    startedBeforeClaim: "unknown",
    preparingMarked: false,
  };
}

export function isIsolatedIngressOwner(ownerId: string, isolated: boolean | undefined): boolean {
  return isolated ?? ownerId.endsWith(ISOLATED_INGRESS_REPLAY_OWNER_SUFFIX);
}

function readRecoveryValue(
  db: EngineConnection,
  queueName: string,
  id: string,
): string | undefined {
  return selectPluginStateEntry(db, { ...RECOVERY_SCOPE, key: recoveryKey(queueName, id), now: 0 })
    ?.value_json;
}

export function readIngressRecovery(
  db: EngineConnection,
  row: ChannelIngressRow,
): IngressRecoveryState | undefined {
  return resolveRecovery(row, readRecoveryValue(db, row.queue_name, row.event_id));
}

export function attachIngressRecovery(
  db: EngineConnection,
  rows: readonly ChannelIngressRow[],
): ChannelIngressRow[] {
  const keys = rows.flatMap((row) =>
    row.status === "completed" ? [] : [recoveryKey(row.queue_name, row.event_id)],
  );
  if (keys.length === 0) {
    return [...rows];
  }
  const values = new Map(
    executeSqliteQuerySync(
      db,
      getPluginStateKysely(db)
        .selectFrom("plugin_state_entries")
        .select(["entry_key", "value_json"])
        .where("plugin_id", "=", RECOVERY_SCOPE.pluginId)
        .where("namespace", "=", RECOVERY_SCOPE.namespace)
        .where("entry_key", "in", sqliteStringSet(keys)),
    ).rows.map((entry) => [entry.entry_key, entry.value_json]),
  );
  return rows.map((row) => {
    const state =
      row.status === "completed"
        ? undefined
        : resolveRecovery(row, values.get(recoveryKey(row.queue_name, row.event_id)));
    return state ? withPublicRecovery(row, state) : row;
  });
}

function withPublicRecovery(
  row: ChannelIngressRow,
  {
    startedBeforeClaim: _startedBeforeClaim,
    preparingMarked: _preparingMarked,
    ...recovery
  }: IngressRecoveryState,
): ChannelIngressRow {
  return { ...row, recovery };
}

export function writeIngressRecovery(
  db: EngineConnection,
  row: ChannelIngressRow,
  state: IngressRecoveryState,
  now: number,
): ChannelIngressRow {
  upsertPluginStateEntry(
    db,
    bindPluginStateEntry({
      ...RECOVERY_SCOPE,
      key: recoveryKey(row.queue_name, row.event_id),
      valueJson: JSON.stringify({
        version: RECOVERY_VERSION,
        row: recoveryBinding(row),
        ...state,
      }),
      createdAt: now,
      expiresAt: null,
    }),
  );
  return withPublicRecovery(row, state);
}

export function deleteIngressRecovery(db: EngineConnection, queueName: string, id: string): void {
  deletePluginStateEntry(db, { ...RECOVERY_SCOPE, key: recoveryKey(queueName, id) });
}

export function deleteIngressRecoveries(
  db: EngineConnection,
  queueName: string,
  ids: readonly string[],
): void {
  if (ids.length === 0) {
    return;
  }
  const keys = executeSqliteQuerySync(
    db,
    getPluginStateKysely(db)
      .selectFrom("plugin_state_entries")
      .select("entry_key")
      .where("plugin_id", "=", RECOVERY_SCOPE.pluginId)
      .where("namespace", "=", RECOVERY_SCOPE.namespace)
      .where("entry_key", "in", sqliteStringSet(ids.map((id) => recoveryKey(queueName, id)))),
  ).rows;
  for (const { entry_key: key } of keys) {
    deletePluginStateEntry(db, { ...RECOVERY_SCOPE, key });
  }
}

export function claimedRecovery(
  previous: IngressRecoveryState | undefined,
  isolated: boolean,
): IngressRecoveryState {
  const state = previous ?? ORDINARY_RECOVERY;
  return {
    ...state,
    phase: "preparing",
    attemptIsolated: isolated,
    started: isolated ? "unknown" : state.started,
    startedBeforeClaim: state.started,
    preparingMarked: false,
  };
}

export function preparingRecovery(
  previous: IngressRecoveryState | undefined,
  isolated: boolean,
): IngressRecoveryState {
  const state = previous ?? ORDINARY_RECOVERY;
  const attemptIsolated = isolated && (!state.preparingMarked || state.attemptIsolated);
  return {
    ...state,
    phase: "preparing",
    attemptIsolated,
    started: attemptIsolated ? "unknown" : state.started,
    preparingMarked: true,
  };
}

export function waitingRecovery(previous: IngressRecoveryState | undefined): IngressRecoveryState {
  const state = previous ?? ORDINARY_RECOVERY;
  return {
    ...state,
    phase: "waiting",
    started: state.startedBeforeClaim,
    preparingMarked: false,
  };
}

export function unclaimedRecovery(
  previous: IngressRecoveryState | undefined,
  changes: Partial<Pick<IngressRecoveryState, "needsIsolation" | "started" | "delayedReplay">> = {},
): IngressRecoveryState {
  const state = { ...(previous ?? ORDINARY_RECOVERY), ...changes };
  return {
    ...state,
    phase: "waiting",
    attemptIsolated: false,
    startedBeforeClaim: state.started,
    preparingMarked: false,
  };
}

function* orphanedRecoveryPages(db: EngineConnection, queueName: string): Generator<string[]> {
  let range: ReturnType<typeof recoveryKeyRange> & { exclusiveStart?: true } =
    recoveryKeyRange(queueName);
  while (true) {
    const keys = selectPluginStateEntriesInKeyRange(db, {
      ...RECOVERY_SCOPE,
      ...range,
      order: "asc",
      limit: RECOVERY_SWEEP_PAGE_SIZE,
      now: 0,
    }).map((entry) => entry.entry_key);
    if (keys.length === 0) {
      return;
    }
    const orphaned = new Set(keys);
    const live = executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<Pick<DB, "channel_ingress_events">>(db)
        .selectFrom("channel_ingress_events")
        .select("event_id")
        .where("queue_name", "=", queueName)
        .where("event_id", "in", sqliteStringSet(keys.map(recoveryEventId)))
        .where("status", "!=", "completed"),
    ).rows;
    for (const row of live) {
      orphaned.delete(recoveryKey(queueName, row.event_id));
    }
    yield [...orphaned];
    if (keys.length < RECOVERY_SWEEP_PAGE_SIZE) {
      return;
    }
    range = { ...range, keyStartInclusive: keys.at(-1)!, exclusiveStart: true };
  }
}

export function hasOrphanedIngressRecovery(db: EngineConnection, queueName: string): boolean {
  for (const keys of orphanedRecoveryPages(db, queueName)) {
    if (keys.length) {
      return true;
    }
  }
  return false;
}

export function deleteOrphanedIngressRecoveries(db: EngineConnection, queueName: string): void {
  for (const keys of orphanedRecoveryPages(db, queueName)) {
    for (const key of keys) {
      deletePluginStateEntry(db, { ...RECOVERY_SCOPE, key });
    }
  }
}
