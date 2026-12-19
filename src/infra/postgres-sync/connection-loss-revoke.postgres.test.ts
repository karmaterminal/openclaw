import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { withEngineStoreAdmission } from "../database-engine/admission-scope.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import {
  readSqliteDatabaseAdmissionRecord,
  retireSqliteDatabaseAdmissionForPath,
} from "../sqlite-database-admission.js";
import {
  onSqliteDatabaseGuardInvalidated,
  readSqliteDatabaseGuardedEpoch,
  type SqliteDatabaseGuardInvalidation,
} from "../sqlite-database-guard.js";
import { admitSqliteSchema } from "../sqlite-schema-facts.js";
import { PostgresSyncConnection } from "./connection.js";
import { usePostgresTestHarness } from "./postgres.test-support.js";

const harness = usePostgresTestHarness("lossrevoke");
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

function admittedAnchor(): { anchor: DatabaseSync; location: string } {
  const location = path.join(harness.directories.make("pg-loss-anchor-"), "anchor.sqlite");
  const anchor = openNodeSqliteDatabase(location);
  anchor.exec("CREATE TABLE IF NOT EXISTS anchor_proof (value INTEGER)");
  admitSqliteSchema(anchor);
  cleanups.push(() => {
    anchor.close();
    retireSqliteDatabaseAdmissionForPath(location);
  });
  return { anchor, location };
}

async function terminate(pid: number): Promise<void> {
  await harness.client.query("SELECT pg_terminate_backend($1)", [pid]);
  for (let attempt = 0; attempt < 200; attempt++) {
    const alive = await harness.client.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [
      pid,
    ]);
    if (alive.rowCount === 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  throw new Error(`backend ${pid} survived termination`);
}

function watchCauses(): SqliteDatabaseGuardInvalidation[] {
  const causes: SqliteDatabaseGuardInvalidation[] = [];
  cleanups.push(onSqliteDatabaseGuardInvalidated(({ cause }) => causes.push(cause)));
  return causes;
}

describe.skipIf(!harness.connection)(
  "PostgreSQL connection loss revokes the anchor's guarded word (S5)",
  () => {
    it("end-bumps on the owning thread before the loss reaches the caller", async () => {
      const schema = `${harness.prefix}_owner`;
      await harness.client.query(`CREATE SCHEMA "${schema}"`);
      const { anchor } = admittedAnchor();
      const record = readSqliteDatabaseAdmissionRecord(anchor)!;
      const connection = withEngineStoreAdmission(
        () => new PostgresSyncConnection(harness.connection!, schema, anchor, schema),
      );
      cleanups.push(() => connection.close());
      const pid = Number(
        withEngineStoreAdmission(
          () => connection.query("SELECT pg_backend_pid() AS pid").rows[0]!.pid,
        ),
      );
      withEngineStoreAdmission(() => connection.query("BEGIN"));
      const causes = watchCauses();
      const before = readSqliteDatabaseGuardedEpoch(record);
      await terminate(pid);
      let observedAtThrow: number | undefined;
      try {
        withEngineStoreAdmission(() => connection.query("SELECT 1"));
      } catch {
        observedAtThrow = readSqliteDatabaseGuardedEpoch(record);
      }
      expect(observedAtThrow).toBe(before + 1);
      expect(causes).toEqual(["connection-lost"]);
    });

    it("end-bumps in the bridge before a retained idle transport reconnects silently", async () => {
      const schema = `${harness.prefix}_idle`;
      await harness.client.query(`CREATE SCHEMA "${schema}"`);
      const { anchor } = admittedAnchor();
      const record = readSqliteDatabaseAdmissionRecord(anchor)!;
      const connection = withEngineStoreAdmission(
        () =>
          new PostgresSyncConnection(harness.connection!, schema, anchor, schema, { reuse: true }),
      );
      cleanups.push(() => connection.close());
      const pid = Number(
        withEngineStoreAdmission(
          () => connection.query("SELECT pg_backend_pid() AS pid").rows[0]!.pid,
        ),
      );
      connection.releaseIdleTransport();
      await terminate(pid);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 100);
      });
      const causes = watchCauses();
      const before = readSqliteDatabaseGuardedEpoch(record);
      const after = withEngineStoreAdmission(
        () => connection.query("SELECT pg_backend_pid() AS pid").rows[0]!.pid,
      );
      expect(Number(after)).not.toBe(pid);
      expect(readSqliteDatabaseGuardedEpoch(record)).toBe(before + 1);
      expect(causes).toEqual(["reload-requested"]);
    });
  },
);
