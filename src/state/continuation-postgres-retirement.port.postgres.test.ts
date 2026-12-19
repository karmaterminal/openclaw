import fs from "node:fs/promises";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { loadAgentPortDescriptor } from "../infra/database-engine/agent-port-descriptor.js";
import { admitDatabasePortDescriptor } from "../infra/database-engine/port-descriptor.js";
import type { PortEndpoint } from "../infra/database-engine/port-types.js";
import { materializeDatabasePort } from "../infra/database-engine/port.worker.js";
import { loadStatePortDescriptor } from "../infra/database-engine/state-port-descriptor.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import * as backups from "../snapshot/database-backup-core.worker.js";
import {
  insertRetiredRow,
  installPredecessorStore,
  retiredRelations,
  type RetirementFamily,
} from "./continuation-postgres-retirement.test-support.js";
import {
  AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";

const configured = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;
const dirs = useAutoCleanupTempDirTracker(afterAll);
const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;
const predecessorVersion = {
  agent: AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  state: STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION,
} as const;
// Open work the boot would settle on SQLite: an unsent adoption and a queued record.
const openWork: Partial<Record<string, Record<string, unknown>>> = {
  agent_delivery_adoptions: { dispatch_state: "not_sent" },
  agent_turn_effect_inventory: { sealed: 0 },
  agent_interrupted_obligations: { disposition: "open_interrupted" },
  continuation_records: { status: "queued", ended_at: null },
};
const loadDescriptor = (family: RetirementFamily, version?: number) =>
  family === "agent" ? loadAgentPortDescriptor(version) : loadStatePortDescriptor(version);
const normalize = (rows: Record<string, unknown>[]) =>
  rows
    .map((row) =>
      JSON.stringify(
        Object.fromEntries(
          Object.entries(row)
            .map(([key, value]) => [
              key,
              value === null || value === undefined
                ? null
                : value instanceof Uint8Array
                  ? Buffer.from(value).toString("hex")
                  : typeof value === "string"
                    ? value
                    : typeof value === "number" || typeof value === "bigint"
                      ? String(value)
                      : JSON.stringify(value),
            ])
            .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
        ),
      ),
    )
    .toSorted();

describe.skipIf(!connection)("PostgreSQL continuation retirement repair route (N25)", () => {
  const client = new Client({ connectionString: connection });
  const namespaces = new Set<string>();
  beforeAll(() => client.connect());
  afterAll(async () => {
    for (const namespace of namespaces) {
      await client.query(`DROP SCHEMA IF EXISTS ${quote(namespace)} CASCADE`);
    }
    await client.end();
  });

  async function populated(family: RetirementFamily) {
    const directory = dirs.make(`retirement-n25-${family}-`);
    const anchorPath = path.join(directory, "anchor.sqlite");
    const namespace = await installPredecessorStore({
      client,
      family,
      anchorPath,
      connection: connection!,
      schemaPrefix: `retirement_n25_${family}`,
    });
    namespaces.add(namespace);
    for (const relation of retiredRelations[family]) {
      await insertRetiredRow(client, namespace, relation, "n25", openWork[relation]);
    }
    const storeId = String(
      (await client.query(`SELECT store_id FROM ${quote(namespace)}.openclaw_schema_meta`)).rows[0]
        .store_id,
    );
    const source: PortEndpoint = { engine: "postgres", db: client, namespace };
    const rows = async (relation: string) =>
      normalize((await client.query(`SELECT * FROM ${quote(namespace)}.${quote(relation)}`)).rows);
    return { directory, anchorPath, namespace, storeId, source, rows };
  }

  it.each(["agent", "state"] as const)(
    "reverse-ports a populated pre-retirement %s store with every continuation row",
    async (family) => {
      const store = await populated(family);
      const descriptor = await loadDescriptor(family, predecessorVersion[family]);
      expect(descriptor.version).toBe(predecessorVersion[family]);
      using destination = openNodeSqliteDatabase(path.join(store.directory, "repaired.sqlite"));
      await materializeDatabasePort({
        source: store.source,
        destination: { engine: "sqlite", db: destination },
        descriptor,
        storeId: store.storeId,
        assertCurrent() {},
      });
      for (const relation of retiredRelations[family]) {
        const copied = normalize(destination.prepare(`SELECT * FROM ${quote(relation)}`).all());
        expect(copied, relation).toHaveLength(1);
        expect(copied, relation).toEqual(await store.rows(relation));
      }
      if (family === "agent") {
        expect(
          destination.prepare("SELECT dispatch_state FROM agent_delivery_adoptions").get()
            ?.dispatch_state,
        ).toBe("not_sent");
      } else {
        expect(destination.prepare("SELECT status FROM continuation_records").get()?.status).toBe(
          "queued",
        );
      }
    },
  );

  it.each(["agent", "state"] as const)(
    "backs up and restores a populated pre-retirement %s store with every continuation row",
    async (family) => {
      const store = await populated(family);
      const descriptor = await loadDescriptor(family, predecessorVersion[family]);
      const directory = path.join(store.directory, "backup");
      await fs.mkdir(directory);
      await fs.copyFile(store.anchorPath, path.join(directory, "anchor.sqlite"));
      const anchor = {
        engine: "postgres" as const,
        storeId: store.storeId,
        namespace: store.namespace,
      };
      const manifest = await backups.exportPostgresBackup({
        client,
        descriptor: await admitDatabasePortDescriptor(store.source, descriptor),
        anchor,
        sourcePath: store.anchorPath,
        directory,
        profile: "exact",
        assertCurrent() {},
      });
      expect(manifest.source.schemaVersion).toBe(predecessorVersion[family]);
      const restored = await backups.restorePostgresBackup({
        client,
        descriptor,
        manifest,
        directory,
        anchorPath: path.join(store.directory, "restored.sqlite"),
        profile: "exact",
        assertCurrent() {},
      });
      namespaces.add(restored.namespace);
      for (const relation of retiredRelations[family]) {
        const copied = normalize(
          (await client.query(`SELECT * FROM ${quote(restored.namespace)}.${quote(relation)}`))
            .rows,
        );
        expect(copied, relation).toHaveLength(1);
        expect(copied, relation).toEqual(await store.rows(relation));
      }
    },
  );
});
