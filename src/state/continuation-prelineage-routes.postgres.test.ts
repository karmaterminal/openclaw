import fs from "node:fs";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { deriveTranscriptPredicateFields } from "../config/sessions/transcript-predicate-fields.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import { loadAgentPortDescriptor } from "../infra/database-engine/agent-port-descriptor.js";
import {
  installDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { admitDatabasePortDescriptor } from "../infra/database-engine/port-descriptor.js";
import type { PortEndpoint } from "../infra/database-engine/port-types.js";
import { materializeDatabasePort } from "../infra/database-engine/port.worker.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import { loadStatePortDescriptor } from "../infra/database-engine/state-port-descriptor.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { isPostgresSqlConnection, type PostgresSqlConnection } from "../infra/sql-connection.js";
import * as backups from "../snapshot/database-backup-core.worker.js";
import {
  installPredecessorStore,
  type RetirementFamily,
} from "./continuation-postgres-retirement.test-support.js";
import { agentEngineSchema, openAgentEngineStore } from "./openclaw-agent-db-engine.js";
import { runWithAgentDatabaseMaintenanceAuthority } from "./openclaw-agent-db-lease.js";
import { closeOpenClawStateDatabaseForTest } from "./openclaw-state-db-cache.js";
import { stateEngineSchema } from "./openclaw-state-db-engine.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";

const configured = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;
const dirs = useAutoCleanupTempDirTracker(afterAll);
const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;
// The last upstream layouts before the fork's lineage steps (upstream 8e3c5dc5: agent 48, state 42).
const preLineageVersion = { agent: 48, state: 42 } as const;
const currentVersion = { agent: agentEngineSchema.version, state: stateEngineSchema.version };
const lineageTables = {
  agent: ["session_nodes", "transcript_events"],
  state: ["delivery_queue_entries", "subagent_runs"],
} as const;
const transcript = [
  ["sess-a", 1, '{"type":"message","id":"e1","message":{"role":"user","content":"hello"}}'],
  ["sess-a", 2, '{"type":"message","id":"e2","parentId":"e1","message":{"role":"assistant"}}'],
  ["sess-b", 1, '{"type":"custom","customType":"marker","id":"e3"}'],
] as const;
const seededTables = {
  agent: ["session_nodes", "session_windows", "transcript_events"],
  state: ["delivery_queue_entries", "subagent_runs"],
} as const;
const loadDescriptor = (family: RetirementFamily, version: number) =>
  family === "agent" ? loadAgentPortDescriptor(version) : loadStatePortDescriptor(version);
const normalize = (rows: Record<string, unknown>[], without: readonly string[] = []) =>
  rows
    .map((row) =>
      JSON.stringify(
        Object.entries(row)
          .filter(([key]) => !without.includes(key))
          .map(([key, value]) => [
            key,
            value === null || value === undefined
              ? null
              : typeof value === "string"
                ? value
                : typeof value === "number" || typeof value === "bigint"
                  ? String(value)
                  : JSON.stringify(value),
          ])
          .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
      ),
    )
    .toSorted();

async function seed(client: Client, family: RetirementFamily, namespace: string) {
  const ns = quote(namespace);
  if (family === "agent") {
    await client.query(`
      INSERT INTO ${ns}.session_nodes (session_key, current_session_id, entry_json, updated_at, label, archive_undo_marker)
        VALUES ('agent:main:main', 'sess-a', '{"sessionId":"sess-a"}', 10, 'main é', NULL),
          ('agent:main:side', 'sess-b', '{"sessionId":"sess-b"}', 20, NULL, 'undo-1');
      INSERT INTO ${ns}.session_windows (session_id, session_key, created_at, updated_at)
        VALUES ('sess-a', 'agent:main:main', 1, 10), ('sess-b', 'agent:main:side', 2, 20);`);
    for (const [session, seq, event] of transcript) {
      const fields = deriveTranscriptPredicateFields(event);
      await client.query(
        `INSERT INTO ${ns}.transcript_events (session_id, seq, event_json, created_at, navigation_type,
          navigation_custom_type, navigation_display, message_role, navigation_last_type,
          navigation_last_custom_type, navigation_valid) VALUES ($1, $2, $3, 100, $4, $5, $6, $7, $8, $9, $10)`,
        [
          session,
          seq,
          event,
          fields.navigation_type,
          fields.navigation_custom_type,
          fields.navigation_display,
          fields.message_role,
          fields.navigation_last_type,
          fields.navigation_last_custom_type,
          fields.navigation_valid,
        ],
      );
    }
  } else {
    await client.query(`
      INSERT INTO ${ns}.delivery_queue_entries (queue_name, id, status, session_key, entry_json, retry_count,
          last_error, enqueued_at, updated_at, failed_at)
        VALUES ('outbound', 'q-1', 'pending', 'agent:main:main', '{"text":"queued é"}', 0, NULL, 1, 1, NULL),
          ('outbound', 'q-2', 'failed', NULL, '{}', 3, 'boom', 2, 3, 3);
      INSERT INTO ${ns}.subagent_runs (run_id, child_session_key, requester_session_key, created_at, payload_json)
        VALUES ('run-1', 'agent:main:subagent:1', 'agent:main:main', 4, '{"task":"one"}'),
          ('run-2', 'agent:main:subagent:2', 'agent:main:side', 5, '{}');`);
  }
}

describe.skipIf(!connection)("PostgreSQL pre-lineage stores through port, restore and open", () => {
  const client = new Client({ connectionString: connection });
  const namespaces = new Set<string>();
  beforeAll(() => client.connect());
  afterAll(async () => {
    for (const namespace of namespaces) {
      await client.query(`DROP SCHEMA IF EXISTS ${quote(namespace)} CASCADE`);
    }
    await client.end();
  });

  async function preLineageStore(family: RetirementFamily) {
    const stateDir = dirs.make(`prelineage-${family}-`);
    const anchorPath =
      family === "agent"
        ? path.join(stateDir, "agent.sqlite")
        : path.join(stateDir, "state", "openclaw.sqlite");
    fs.mkdirSync(path.dirname(anchorPath), { recursive: true });
    const schemaPrefix = `prelineage_${family}`;
    const namespace = await installPredecessorStore({
      client,
      family,
      anchorPath,
      connection: connection!,
      schemaPrefix,
      firstUse: "absent",
      version: preLineageVersion[family],
    });
    namespaces.add(namespace);
    await seed(client, family, namespace);
    const storeId = String(
      (await client.query(`SELECT store_id FROM ${quote(namespace)}.openclaw_schema_meta`)).rows[0]
        .store_id,
    );
    const source: PortEndpoint = { engine: "postgres", db: client, namespace };
    const rows = async (table: string, schema = namespace, without: readonly string[] = []) =>
      normalize(
        (await client.query(`SELECT * FROM ${quote(schema)}.${quote(table)}`)).rows,
        without,
      );
    const before = Object.fromEntries(
      await Promise.all(seededTables[family].map(async (table) => [table, await rows(table)])),
    ) as Record<string, string[]>;
    return { stateDir, anchorPath, schemaPrefix, namespace, storeId, source, rows, before };
  }

  it.each(["agent", "state"] as const)(
    "reverse-ports a pre-lineage %s store with every row and no lineage column",
    async (family) => {
      const store = await preLineageStore(family);
      const descriptor = await loadDescriptor(family, preLineageVersion[family]);
      using destination = openNodeSqliteDatabase(path.join(store.stateDir, "reverse.sqlite"));
      await materializeDatabasePort({
        source: store.source,
        destination: { engine: "sqlite", db: destination },
        descriptor,
        storeId: store.storeId,
        assertCurrent() {},
      });
      for (const table of seededTables[family]) {
        const columns = (
          await client.query(`SELECT * FROM ${quote(store.namespace)}.${quote(table)} LIMIT 0`)
        ).fields.map(({ name }) => name);
        const copied = (
          destination.prepare(`SELECT * FROM ${quote(table)}`).all() as Record<string, unknown>[]
        ).map((row) => Object.fromEntries(columns.map((column) => [column, row[column]])));
        expect(normalize(copied), table).toEqual(store.before[table]);
      }
      for (const table of lineageTables[family]) {
        expect(
          destination
            .prepare(`SELECT name FROM pragma_table_info(?) WHERE name = 'owner_lineage_id'`)
            .get(table),
          table,
        ).toBeUndefined();
      }
    },
  );

  it.each(["agent", "state"] as const)(
    "backs up and restores a pre-lineage %s store with every row and no lineage column",
    async (family) => {
      const store = await preLineageStore(family);
      const descriptor = await loadDescriptor(family, preLineageVersion[family]);
      const directory = path.join(store.stateDir, "backup");
      fs.mkdirSync(directory);
      fs.copyFileSync(store.anchorPath, path.join(directory, "anchor.sqlite"));
      const manifest = await backups.exportPostgresBackup({
        client,
        descriptor: await admitDatabasePortDescriptor(store.source, descriptor),
        anchor: { engine: "postgres", storeId: store.storeId, namespace: store.namespace },
        sourcePath: store.anchorPath,
        directory,
        profile: "exact",
        assertCurrent() {},
      });
      const restored = await backups.restorePostgresBackup({
        client,
        descriptor,
        manifest,
        directory,
        anchorPath: path.join(store.stateDir, "restored.sqlite"),
        profile: "exact",
        assertCurrent() {},
      });
      namespaces.add(restored.namespace);
      for (const table of seededTables[family]) {
        expect(await store.rows(table, restored.namespace), table).toEqual(store.before[table]);
      }
      for (const table of lineageTables[family]) {
        expect(
          (
            await client.query(
              `SELECT 1 FROM information_schema.columns
               WHERE table_schema = $1 AND table_name = $2 AND column_name = 'owner_lineage_id'`,
              [restored.namespace, table],
            )
          ).rowCount,
          table,
        ).toBe(0);
      }
    },
  );

  it.each(["agent", "state"] as const)(
    "migrates a pre-lineage %s store to the current schema through its production opener",
    async (family) => {
      const store = await preLineageStore(family);
      const selection = {
        effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
        postgres: { connection: connection!, schemaPrefix: store.schemaPrefix },
      };
      const storeVersion = (db: unknown) => {
        if (!isPostgresSqlConnection(db)) {
          throw new Error("Expected the PostgreSQL owner");
        }
        return Number(
          (db as PostgresSqlConnection).prepare("SELECT version FROM openclaw_schema_meta").get()
            ?.version,
        );
      };
      let version: number;
      if (family === "agent") {
        // Doctor holds this lease in production; the open behind it is the production schema owner.
        const authority = {
          signal: new AbortController().signal,
          assertCurrent() {},
          assertOwned() {},
          assertOwnedInTransaction() {},
        };
        version = await runWithAgentDatabaseMaintenanceAuthority(
          authority,
          store.anchorPath,
          async () =>
            withDatabaseEngineSelection(selection, () =>
              withEngineStoreAdmission(() => {
                using anchor = openNodeSqliteDatabase(store.anchorPath);
                const db = openAgentEngineStore(anchor, "main", store.anchorPath, true);
                try {
                  return storeVersion(db);
                } finally {
                  db.close();
                }
              }),
            ),
        );
      } else {
        installDatabaseEngineSelection(selection);
        try {
          version = withEngineStoreAdmission(() =>
            storeVersion(
              openOpenClawStateDatabase({
                path: store.anchorPath,
                env: { ...process.env, OPENCLAW_STATE_DIR: store.stateDir },
              }).db,
            ),
          );
        } finally {
          closeOpenClawStateDatabaseForTest();
        }
      }
      expect(version).toBe(currentVersion[family]);
      for (const table of seededTables[family]) {
        const lineage = lineageTables[family].some((name) => name === table);
        expect(await store.rows(table, store.namespace, ["owner_lineage_id"]), table).toEqual(
          store.before[table],
        );
        if (lineage) {
          expect(
            (
              await client.query(
                `SELECT count(*)::int AS n FROM ${quote(store.namespace)}.${quote(table)}
                 WHERE owner_lineage_id IS NOT NULL`,
              )
            ).rows[0].n,
            table,
          ).toBe(0);
        }
      }
    },
  );
});
