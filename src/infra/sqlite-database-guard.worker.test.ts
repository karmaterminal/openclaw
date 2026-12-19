import { once } from "node:events";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import {
  captureSqliteDatabaseAdmissions,
  readSqliteDatabaseAdmissionRecord,
  retireSqliteDatabaseAdmissionForPath,
  trackSqliteDatabaseAdmissionWorker,
} from "./sqlite-database-admission.js";
import {
  hasOtherSqliteDatabaseGuardedWriter,
  onSqliteDatabaseGuardInvalidated,
  readSqliteDatabaseGuardedEpoch,
  readSqliteDatabaseGuardedWriterDepth,
} from "./sqlite-database-guard.js";
import { admitSqliteSchema } from "./sqlite-schema-facts.js";
import { createSqliteDatabaseAdmissionRelay } from "./sqlite-worker-operation-admission.js";

const databases: DatabaseSync[] = [];
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(() => {
    for (const database of databases.splice(0)) {
      if (database.isOpen) {
        database.close();
      }
    }
    cleanup();
  }),
);

function guardedWriterWorker(location: string, port: import("node:worker_threads").MessagePort) {
  return new Worker(
    `
    const { parentPort, workerData } = require("node:worker_threads");
    (async () => {
      const { register } = await import(workerData.loader);
      register();
      const { openNodeSqliteDatabase } = await import(workerData.native);
      const { admitSqliteSchema } = await import(workerData.schema);
      const admission = await import(workerData.admission);
      const guard = await import(workerData.guard);
      const { exchangeSqliteDatabaseAdmissions } = await import(workerData.relay);
      const exchange = (callback) => admission.withSqliteDatabaseAdmissionExchange(
        (records, location, create, observed) =>
          exchangeSqliteDatabaseAdmissions(workerData.port, records, location, create, observed),
        callback);
      const database = exchange(() => openNodeSqliteDatabase(workerData.location));
      exchange(() => admitSqliteSchema(database));
      const record = exchange(() => admission.readSqliteDatabaseAdmissionRecord(database));
      const entered = guard.enterSqliteDatabaseGuardedWrite(record);
      parentPort.postMessage({ entered, depth: guard.readSqliteDatabaseGuardedWriterDepth(record) });
      await new Promise((resolve) => parentPort.once("message", resolve));
      process.exit(0);
    })().catch((error) => { throw error; });
  `,
    {
      eval: true,
      execArgv: [],
      workerData: {
        location,
        port,
        loader: import.meta.resolve("tsx/esm/api"),
        native: new URL("./node-sqlite.ts", import.meta.url).href,
        schema: new URL("./sqlite-schema-facts.ts", import.meta.url).href,
        admission: new URL("./sqlite-database-admission.ts", import.meta.url).href,
        guard: new URL("./sqlite-database-guard.ts", import.meta.url).href,
        relay: new URL("./sqlite-worker-database-admission-relay.ts", import.meta.url).href,
      },
      transferList: [port],
    },
  );
}

it("settles a dead worker's guarded write as unknown: end-bump, zeroed cell, reload request", async () => {
  const location = path.join(tempDirs.make("sqlite-guard-worker-"), "guarded.sqlite");
  const host = openNodeSqliteDatabase(location);
  databases.push(host);
  host.exec("CREATE TABLE proof (value INTEGER)");
  admitSqliteSchema(host);
  const record = readSqliteDatabaseAdmissionRecord(host)!;
  const snapshot = captureSqliteDatabaseAdmissions().find((entry) => entry.location === location)!;
  const relay = createSqliteDatabaseAdmissionRelay(() => {});
  relay.bindDatabaseAuthority({
    databasePath: location,
    databaseIdentity: { ...snapshot.physicalIdentity, databasePath: location },
    assertAccess() {},
    acquireSchema() {
      throw new Error("Unexpected schema acquisition");
    },
  });
  const invalidations: string[] = [];
  const unsubscribe = onSqliteDatabaseGuardInvalidated(({ record: target, cause }) => {
    if (target === record) {
      invalidations.push(cause);
    }
  });
  const worker = guardedWriterWorker(location, relay.port);
  trackSqliteDatabaseAdmissionWorker(worker);
  try {
    const [entered] = await once(worker, "message");
    expect(entered).toEqual({ entered: true, depth: 1 });
    expect(hasOtherSqliteDatabaseGuardedWriter(record)).toBe(true);
    expect(readSqliteDatabaseGuardedWriterDepth(record, worker.threadId)).toBe(1);
    const epoch = readSqliteDatabaseGuardedEpoch(record);
    const exited = once(worker, "exit");
    worker.postMessage("exit", []);
    await exited;
    expect(invalidations).toEqual(["worker-exit"]);
    expect(readSqliteDatabaseGuardedEpoch(record)).toBe(epoch + 1);
    expect(hasOtherSqliteDatabaseGuardedWriter(record)).toBe(false);
  } finally {
    unsubscribe();
    await worker.terminate();
    await relay.finish();
    host.close();
    retireSqliteDatabaseAdmissionForPath(location);
  }
});
