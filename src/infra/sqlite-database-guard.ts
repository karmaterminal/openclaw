import { BroadcastChannel, threadId } from "node:worker_threads";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";
import {
  GUARDED_EPOCH_EXHAUSTED,
  advanceGuardedEpochFrom,
  bumpGuardedEpoch,
  enterGuardedWriter,
  leaveGuardedWriter,
  readGuardedEpoch,
} from "./guarded-epoch-word.js";
import {
  SqliteDatabaseGenerationSlot,
  SqliteDatabaseReferenceSlot,
  type Admission,
} from "./sqlite-database-admission-record.js";

const guardInvalidations = [
  "writer-unknown",
  "worker-exit",
  "owner-lost",
  "unscoped-write",
  "connection-lost",
  "gated-write",
  "reload-requested",
] as const;

export type SqliteDatabaseGuardInvalidation = (typeof guardInvalidations)[number];

type GuardedRecord = Pick<Admission, "generation" | "references">;

export type SqliteDatabaseGuardInvalidated = {
  record: Admission;
  cause: SqliteDatabaseGuardInvalidation;
};

const guardListeners = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteDatabaseGuardInvalidated"),
  () => new Set<(event: SqliteDatabaseGuardInvalidated) => void>(),
);
const GUARD_NOTICE_CHANNEL = "openclaw.sqliteDatabaseGuardNotice";
const guardNotices = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteDatabaseGuardNotices"),
  () => ({
    channel: undefined as BroadcastChannel | undefined,
    resolve: undefined as ((identity: string) => Admission | undefined) | undefined,
  }),
);

function noticeChannel(): BroadcastChannel {
  if (!guardNotices.channel) {
    const channel = new BroadcastChannel(GUARD_NOTICE_CHANNEL);
    channel.unref();
    guardNotices.channel = channel;
  }
  return guardNotices.channel;
}

export function receiveSqliteDatabaseGuardNotices(
  resolve: (identity: string) => Admission | undefined,
): void {
  if (threadId !== 0 || guardNotices.resolve) {
    return;
  }
  guardNotices.resolve = resolve;
  noticeChannel().addEventListener("message", (event) => {
    const data: unknown = "data" in event ? event.data : undefined;
    if (
      typeof data !== "object" ||
      data === null ||
      !("identity" in data) ||
      typeof data.identity !== "string" ||
      !("cause" in data) ||
      typeof data.cause !== "string"
    ) {
      return;
    }
    const cause = guardInvalidations.find((candidate) => candidate === data.cause);
    if (!cause) {
      return;
    }
    const record = guardNotices.resolve?.(data.identity);
    if (record) {
      notifyListeners(guardListeners, { record, cause });
    }
  });
}

function postGuardNotice(record: Admission, cause: SqliteDatabaseGuardInvalidation): void {
  if (threadId !== 0) {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A Node BroadcastChannel has no Window target origin.
    noticeChannel().postMessage({ identity: record.identity, cause });
  }
}

function epochWord(record: Pick<Admission, "generation">): Int32Array<SharedArrayBuffer> {
  return new Int32Array(record.generation);
}

export function readSqliteDatabaseGuardedEpoch(record: Pick<Admission, "generation">): number {
  return readGuardedEpoch(epochWord(record), SqliteDatabaseGenerationSlot.guardedEpoch);
}

export function isSqliteDatabaseGuardedEpochExhausted(epoch: number): boolean {
  return epoch === GUARDED_EPOCH_EXHAUSTED;
}

export function bumpSqliteDatabaseGuardedEpoch(record: Pick<Admission, "generation">): number {
  return bumpGuardedEpoch(epochWord(record), SqliteDatabaseGenerationSlot.guardedEpoch);
}

export function advanceSqliteDatabaseGuardedEpochFrom(
  record: Pick<Admission, "generation">,
  expected: number,
): boolean {
  return advanceGuardedEpochFrom(
    epochWord(record),
    SqliteDatabaseGenerationSlot.guardedEpoch,
    expected,
  );
}

export function onSqliteDatabaseGuardInvalidated(
  listener: (event: SqliteDatabaseGuardInvalidated) => void,
): () => void {
  return registerListener(guardListeners, listener);
}

export function invalidateSqliteDatabaseGuard(
  record: Admission,
  cause: SqliteDatabaseGuardInvalidation,
): void {
  bumpSqliteDatabaseGuardedEpoch(record);
  notifyListeners(guardListeners, { record, cause });
  postGuardNotice(record, cause);
}

export function requestSqliteDatabaseGuardReload(record: Admission): void {
  notifyListeners(guardListeners, { record, cause: "reload-requested" });
  postGuardNotice(record, "reload-requested");
}

function ownReferenceCell(record: GuardedRecord): Int32Array<SharedArrayBuffer> | undefined {
  const cell = record.references.get(threadId);
  return cell ? new Int32Array(cell) : undefined;
}

export function enterSqliteDatabaseGuardedWrite(record: GuardedRecord): boolean {
  const cell = ownReferenceCell(record);
  if (!cell) {
    return false;
  }
  enterGuardedWriter(cell, SqliteDatabaseReferenceSlot.guardedWrites);
  return true;
}

export function leaveSqliteDatabaseGuardedWrite(record: GuardedRecord): void {
  const cell = ownReferenceCell(record);
  if (cell) {
    leaveGuardedWriter(cell, SqliteDatabaseReferenceSlot.guardedWrites);
  }
}

export function readSqliteDatabaseGuardedWriterDepth(
  record: GuardedRecord,
  owner: number = threadId,
): number {
  const cell = record.references.get(owner);
  return cell ? Atomics.load(new Int32Array(cell), SqliteDatabaseReferenceSlot.guardedWrites) : 0;
}

export function readOtherSqliteDatabaseGuardedWriters(record: GuardedRecord): number[] {
  const depths: number[] = [];
  for (const [owner, cell] of record.references) {
    if (owner !== threadId) {
      depths.push(
        owner,
        Atomics.load(new Int32Array(cell), SqliteDatabaseReferenceSlot.guardedWrites),
      );
    }
  }
  return depths;
}

export function hasOtherSqliteDatabaseGuardedWriter(record: GuardedRecord): boolean {
  for (const [owner, cell] of record.references) {
    if (
      owner !== threadId &&
      Atomics.load(new Int32Array(cell), SqliteDatabaseReferenceSlot.guardedWrites) > 0
    ) {
      return true;
    }
  }
  return false;
}

export function settleSqliteDatabaseGuardedWorker(record: Admission, owner: number): void {
  const cell = owner > 0 ? record.references.get(owner) : undefined;
  if (
    cell &&
    Atomics.exchange(new Int32Array(cell), SqliteDatabaseReferenceSlot.guardedWrites, 0) > 0
  ) {
    invalidateSqliteDatabaseGuard(record, "worker-exit");
  }
}

export type SqliteDatabaseGuardedFactValue<T> = { guardedEpoch: number; payload: T };

export function isSqliteDatabaseGuardedFactValue(
  value: unknown,
): value is SqliteDatabaseGuardedFactValue<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "guardedEpoch" in value &&
    typeof value.guardedEpoch === "number" &&
    "payload" in value
  );
}
