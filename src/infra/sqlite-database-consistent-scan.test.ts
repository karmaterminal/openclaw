import { renameSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import { SqliteDatabaseReferenceSlot, type Admission } from "./sqlite-database-admission-record.js";
import {
  publishSqliteDatabaseGuardedFact,
  readSqliteDatabaseAdmissionRecord,
  retireSqliteDatabaseAdmissionForPath,
  revokeSqliteDatabaseAdmissionsForPath,
} from "./sqlite-database-admission.js";
import {
  scanSqliteDatabaseFactsConsistently,
  type SqliteConsistentScanEntry,
  type SqliteConsistentScanOwnBracket,
} from "./sqlite-database-consistent-scan.js";
import {
  bumpSqliteDatabaseGuardedEpoch,
  invalidateSqliteDatabaseGuard,
  readSqliteDatabaseGuardedEpoch,
} from "./sqlite-database-guard.js";
import { admitSqliteSchema } from "./sqlite-schema-facts.js";

const factKey = { name: "test.guarded-keys", schemaDependent: true, writer: "host" } as const;
const rootKey = { name: "test.guarded-roster", schemaDependent: true, writer: "host" } as const;

const databases: DatabaseSync[] = [];
const locations: string[] = [];
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(() => {
    for (const database of databases.splice(0)) {
      if (database.isOpen) {
        database.close();
      }
    }
    for (const location of locations.splice(0)) {
      retireSqliteDatabaseAdmissionForPath(location);
    }
    cleanup();
  }),
);

function store(root: string, name: string) {
  const location = path.join(root, `${name}.sqlite`);
  const database = openNodeSqliteDatabase(location);
  databases.push(database);
  locations.push(location);
  database.exec("CREATE TABLE IF NOT EXISTS proof (value TEXT)");
  admitSqliteSchema(database);
  const record = readSqliteDatabaseAdmissionRecord(database);
  if (!record) {
    throw new Error("store was not admitted");
  }
  return { location, database, record };
}

function publish(record: Admission, key: typeof factKey | typeof rootKey, payload: unknown) {
  const epoch = publishSqliteDatabaseGuardedFact(record, key, payload, {
    expectedEpoch: readSqliteDatabaseGuardedEpoch(record),
    advance: false,
    ownGuardedWrites: 0,
    ownerCurrent: true,
  });
  expect(epoch).toBe(readSqliteDatabaseGuardedEpoch(record));
}

type Role = "root" | "store";

function fixture() {
  const root = tempDirs.make("consistent-scan-");
  const roster = store(root, "roster");
  const a = store(root, "a");
  const b = store(root, "b");
  publish(roster.record, rootKey, [a.location, b.location]);
  publish(a.record, factKey, []);
  publish(b.record, factKey, []);
  return { root, roster, a, b };
}

function scan(
  rosterLocation: string,
  key: string,
  options: {
    afterEntry?: (entry: SqliteConsistentScanEntry<Role>) => void;
    ownBracket?: (record: Admission) => SqliteConsistentScanOwnBracket<Set<string>> | undefined;
  } = {},
) {
  return scanSqliteDatabaseFactsConsistently<Role, "binding", Set<string>>({
    root: { location: rosterLocation, factName: rootKey.name, role: "root" },
    coverage: (payload) =>
      Array.isArray(payload)
        ? payload.map((location: string) => ({
            location,
            factName: factKey.name,
            role: "store" as const,
          }))
        : { unknown: "binding" },
    validate: () => undefined,
    evaluate(entry, payload, pending) {
      const present =
        (Array.isArray(payload) && payload.includes(key)) || pending?.has(key) === true;
      options.afterEntry?.(entry);
      return present ? "present" : "absent";
    },
    ownBracket: (record) => options.ownBracket?.(record),
  });
}

describe("consistent scan over guarded facts", () => {
  it("answers absent from a quiet vector and present from any entry", () => {
    const { roster, b } = fixture();
    expect(scan(roster.location, "K")).toEqual({ verdict: "absent", attempts: 1 });
    publish(b.record, factKey, ["K"]);
    expect(scan(roster.location, "K")).toMatchObject({
      verdict: "present",
      entry: { location: b.location },
    });
  });

  it("refuses when a captured fact is revoked inside the window (current cell)", () => {
    const { roster, a } = fixture();
    let revoked = false;
    const result = scan(roster.location, "K", {
      afterEntry(entry) {
        if (entry.location === a.location && !revoked) {
          revoked = true;
          revokeSqliteDatabaseAdmissionsForPath(a.location);
        }
      },
    });
    expect(result).toMatchObject({ verdict: "unknown", reason: "not_loaded" });
  });

  it("refuses when the epoch word moves without a publication inside the window", () => {
    const { roster, a } = fixture();
    let bumped = false;
    const result = scan(roster.location, "K", {
      afterEntry(entry) {
        if (entry.location === a.location && !bumped) {
          bumped = true;
          invalidateSqliteDatabaseGuard(a.record, "writer-unknown");
        }
      },
    });
    expect(result).toMatchObject({ verdict: "unknown", reason: "stale_epoch" });
  });

  it("refuses when the captured record retires and a successor holds the key", () => {
    const { root, roster, a } = fixture();
    const replacement = store(root, "replacement");
    replacement.database.close();
    retireSqliteDatabaseAdmissionForPath(replacement.location);
    let replaced = false;
    const result = scan(roster.location, "K", {
      afterEntry(entry) {
        if (entry.location !== a.location || replaced) {
          return;
        }
        replaced = true;
        a.database.close();
        retireSqliteDatabaseAdmissionForPath(a.location);
        renameSync(replacement.location, a.location);
        const successor = store(root, "a");
        publish(successor.record, factKey, ["K"]);
      },
    });
    expect(result).toMatchObject({ verdict: "unknown", reason: "not_loaded" });
  });

  it("retries a finished publication and refuses scan_unstable after three windows", () => {
    const { roster, a } = fixture();
    let windows = 0;
    const result = scan(roster.location, "K", {
      afterEntry(entry) {
        if (entry.location === a.location && windows < 3) {
          windows++;
          publish(a.record, factKey, []);
        }
      },
    });
    expect(windows).toBe(3);
    expect(result).toEqual({ verdict: "unknown", reason: "scan_unstable", attempts: 3 });
  });

  it("answers from a retried capture after one finished publication", () => {
    const { roster, a } = fixture();
    let published = false;
    const result = scan(roster.location, "K", {
      afterEntry(entry) {
        if (entry.location === a.location && !published) {
          published = true;
          publish(a.record, factKey, ["K"]);
        }
      },
    });
    expect(result).toMatchObject({
      verdict: "present",
      attempts: 2,
      entry: { location: a.location },
    });
  });

  it("N15(b): a writer that goes in flight inside the window refuses writer_in_flight with no retry", () => {
    const { roster, a } = fixture();
    const before = a.record.references;
    const otherThread = new SharedArrayBuffer(
      Int32Array.BYTES_PER_ELEMENT * Object.keys(SqliteDatabaseReferenceSlot).length,
    );
    try {
      const result = scan(roster.location, "K", {
        afterEntry(entry) {
          if (entry.location === a.location && a.record.references === before) {
            Atomics.store(
              new Int32Array(otherThread),
              SqliteDatabaseReferenceSlot.guardedWrites,
              1,
            );
            a.record.references = new Map(before).set(-7, otherThread);
          }
        },
      });
      expect(result).toEqual({
        verdict: "unknown",
        reason: "writer_in_flight",
        entry: { location: a.location, factName: factKey.name, role: "store" },
        attempts: 1,
      });
    } finally {
      a.record.references = before;
    }
  });

  it("applies the own-thread exception only to a scoped bracket opened at the fact's epoch", () => {
    const { roster, a } = fixture();
    const openedAtEpoch = bumpSqliteDatabaseGuardedEpoch(a.record);
    const pending = new Set(["K0"]);
    const own = (unscoped: boolean) => (record: Admission) =>
      record === a.record ? { openedAtEpoch, unscoped, pending } : undefined;
    expect(scan(roster.location, "K0", { ownBracket: own(false) })).toMatchObject({
      verdict: "present",
    });
    expect(scan(roster.location, "other", { ownBracket: own(false) })).toMatchObject({
      verdict: "absent",
    });
    expect(scan(roster.location, "other", { ownBracket: own(true) })).toMatchObject({
      verdict: "unknown",
      reason: "writer_in_flight",
    });
    expect(scan(roster.location, "other")).toMatchObject({
      verdict: "unknown",
      reason: "stale_epoch",
    });
  });

  it("refuses an unloaded roster entry", () => {
    const root = tempDirs.make("consistent-scan-unloaded-");
    const roster = store(root, "roster");
    expect(scan(roster.location, "K")).toMatchObject({
      verdict: "unknown",
      reason: "not_loaded",
      entry: { role: "root" },
    });
    expect(scan(path.join(root, "missing.sqlite"), "K")).toMatchObject({
      verdict: "unknown",
      reason: "no_record",
    });
  });
});
