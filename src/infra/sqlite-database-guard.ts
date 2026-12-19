import { threadId } from "node:worker_threads";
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

export type SqliteDatabaseGuardInvalidation =
  | "writer-unknown"
  | "worker-exit"
  | "owner-lost"
  | "unscoped-write"
  | "connection-lost"
  | "gated-write";

type GuardedRecord = Pick<Admission, "generation" | "references">;

export type SqliteDatabaseGuardInvalidated = {
  record: Admission;
  cause: SqliteDatabaseGuardInvalidation;
};

const guardListeners = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteDatabaseGuardInvalidated"),
  () => new Set<(event: SqliteDatabaseGuardInvalidated) => void>(),
);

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
