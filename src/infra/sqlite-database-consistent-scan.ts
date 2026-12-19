import {
  isSqliteDatabaseAdmissionRetired,
  readSqliteDatabaseFactRevision,
  type Admission,
  type AdmissionFact,
} from "./sqlite-database-admission-record.js";
import { peekSqliteDatabaseAdmissionRecordForPath } from "./sqlite-database-admission.js";
import {
  isSqliteDatabaseGuardedEpochExhausted,
  isSqliteDatabaseGuardedFactValue,
  readOtherSqliteDatabaseGuardedWriters,
  readSqliteDatabaseGuardedEpoch,
  readSqliteDatabaseGuardedWriterDepth,
} from "./sqlite-database-guard.js";

export const SQLITE_CONSISTENT_SCAN_MAX_ATTEMPTS = 3;

export type SqliteConsistentScanEntry<Role extends string = string> = {
  location: string;
  factName: string;
  role: Role;
};

export type SqliteConsistentScanInvalid =
  | "no_record"
  | "not_loaded"
  | "epoch_exhausted"
  | "writer_in_flight"
  | "stale_epoch";

export type SqliteConsistentScanOwnBracket<Pending> = {
  openedAtEpoch: number;
  unscoped: boolean;
  pending?: Pending;
};

type Capture<Role extends string, Pending> = {
  entry: SqliteConsistentScanEntry<Role>;
  record: Admission | undefined;
  generationId: string | undefined;
  retired: boolean;
  fact: AdmissionFact | undefined;
  current: number;
  revision: number | undefined;
  currentRevision: number | undefined;
  epoch: number;
  writers: number[];
  ownWriters: number;
  own: SqliteConsistentScanOwnBracket<Pending> | undefined;
  factEpoch: number | undefined;
  payload: unknown;
};

export type SqliteConsistentScanResult<Role extends string, Reason extends string> =
  | { verdict: "absent"; attempts: number }
  | { verdict: "present"; entry: SqliteConsistentScanEntry<Role>; attempts: number }
  | {
      verdict: "unknown";
      reason: Reason | SqliteConsistentScanInvalid | "scan_unstable";
      entry?: SqliteConsistentScanEntry<Role>;
      attempts: number;
    };

export type SqliteConsistentScanPlan<Role extends string, Reason extends string, Pending> = {
  root: SqliteConsistentScanEntry<Role>;
  coverage(rootPayload: unknown): readonly SqliteConsistentScanEntry<Role>[] | { unknown: Reason };
  validate(
    entry: SqliteConsistentScanEntry<Role>,
    payload: unknown,
    record: Admission,
  ): Reason | undefined;
  evaluate(
    entry: SqliteConsistentScanEntry<Role>,
    payload: unknown,
    pending: Pending | undefined,
  ): "present" | "absent";
  ownBracket(record: Admission): SqliteConsistentScanOwnBracket<Pending> | undefined;
};

function capture<Role extends string, Pending>(
  entry: SqliteConsistentScanEntry<Role>,
  plan: Pick<SqliteConsistentScanPlan<Role, string, Pending>, "ownBracket">,
): Capture<Role, Pending> {
  const record = peekSqliteDatabaseAdmissionRecordForPath(entry.location);
  const fact = record?.facts.get(entry.factName);
  const value = fact?.value;
  const guarded = isSqliteDatabaseGuardedFactValue(value) ? value : undefined;
  return {
    entry,
    record,
    generationId: record?.generationId,
    retired: record ? isSqliteDatabaseAdmissionRetired(record) : true,
    fact,
    current: fact ? Atomics.load(new Int32Array(fact.current), 0) : 0,
    revision: fact?.revision,
    currentRevision:
      record && fact ? readSqliteDatabaseFactRevision(record, fact.schemaDependent) : undefined,
    epoch: record ? readSqliteDatabaseGuardedEpoch(record) : -1,
    writers: record ? readOtherSqliteDatabaseGuardedWriters(record) : [],
    ownWriters: record ? readSqliteDatabaseGuardedWriterDepth(record) : 0,
    own: record ? plan.ownBracket(record) : undefined,
    factEpoch: guarded?.guardedEpoch,
    payload: guarded?.payload,
  };
}

function invalidity<Role extends string, Pending>(
  captured: Capture<Role, Pending>,
): SqliteConsistentScanInvalid | undefined {
  if (!captured.record) {
    return "no_record";
  }
  if (
    captured.retired ||
    !captured.fact ||
    captured.current !== 1 ||
    captured.revision !== captured.currentRevision ||
    captured.factEpoch === undefined
  ) {
    return "not_loaded";
  }
  if (isSqliteDatabaseGuardedEpochExhausted(captured.epoch)) {
    return "epoch_exhausted";
  }
  for (let index = 1; index < captured.writers.length; index += 2) {
    if (captured.writers[index]! > 0) {
      return "writer_in_flight";
    }
  }
  if (captured.own?.unscoped) {
    return "writer_in_flight";
  }
  if (captured.factEpoch === captured.epoch && !captured.own) {
    return undefined;
  }
  if (
    captured.own &&
    captured.epoch === captured.own.openedAtEpoch + 1 &&
    captured.factEpoch === captured.own.openedAtEpoch
  ) {
    return undefined;
  }
  return "stale_epoch";
}

function sameCapture<Role extends string, Pending>(
  before: Capture<Role, Pending>,
  after: Capture<Role, Pending>,
): boolean {
  return (
    before.record === after.record &&
    before.generationId === after.generationId &&
    before.retired === after.retired &&
    before.fact === after.fact &&
    before.current === after.current &&
    before.revision === after.revision &&
    before.currentRevision === after.currentRevision &&
    before.epoch === after.epoch &&
    before.ownWriters === after.ownWriters &&
    before.own?.openedAtEpoch === after.own?.openedAtEpoch &&
    before.own?.unscoped === after.own?.unscoped &&
    before.writers.length === after.writers.length &&
    before.writers.every((value, index) => after.writers[index] === value)
  );
}

export function scanSqliteDatabaseFactsConsistently<
  Role extends string,
  Reason extends string,
  Pending,
>(plan: SqliteConsistentScanPlan<Role, Reason, Pending>): SqliteConsistentScanResult<Role, Reason> {
  for (let attempt = 1; attempt <= SQLITE_CONSISTENT_SCAN_MAX_ATTEMPTS; attempt++) {
    const vector: Capture<Role, Pending>[] = [];
    const rootCapture = capture(plan.root, plan);
    const rootInvalid =
      invalidity(rootCapture) ?? plan.validate(plan.root, rootCapture.payload, rootCapture.record!);
    if (rootInvalid) {
      return { verdict: "unknown", reason: rootInvalid, entry: plan.root, attempts: attempt };
    }
    vector.push(rootCapture);
    const coverage = plan.coverage(rootCapture.payload);
    if ("unknown" in coverage) {
      return { verdict: "unknown", reason: coverage.unknown, entry: plan.root, attempts: attempt };
    }
    for (const entry of coverage) {
      const captured = capture(entry, plan);
      if (captured.factEpoch !== undefined && captured.current === 1) {
        const pending = captured.own && !captured.own.unscoped ? captured.own.pending : undefined;
        if (plan.evaluate(entry, captured.payload, pending) === "present") {
          return { verdict: "present", entry, attempts: attempt };
        }
      }
      const invalid =
        invalidity(captured) ?? plan.validate(entry, captured.payload, captured.record!);
      if (invalid) {
        return { verdict: "unknown", reason: invalid, entry, attempts: attempt };
      }
      vector.push(captured);
    }
    let changed = false;
    for (const before of vector) {
      const after = capture(before.entry, plan);
      const invalid =
        after.record !== before.record
          ? "not_loaded"
          : (invalidity(after) ?? plan.validate(after.entry, after.payload, after.record!));
      if (invalid) {
        return { verdict: "unknown", reason: invalid, entry: after.entry, attempts: attempt };
      }
      if (!sameCapture(before, after)) {
        changed = true;
      }
    }
    if (!changed) {
      return { verdict: "absent", attempts: attempt };
    }
  }
  return {
    verdict: "unknown",
    reason: "scan_unstable",
    attempts: SQLITE_CONSISTENT_SCAN_MAX_ATTEMPTS,
  };
}
