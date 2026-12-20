import { expect, it } from "vitest";
import { loadAgentPortDescriptor } from "../infra/database-engine/agent-port-descriptor.js";
import type { StoreSchema } from "../infra/database-engine/contract.js";
import type { PortDescriptor } from "../infra/database-engine/port-types.js";
import { loadStatePortDescriptor } from "../infra/database-engine/state-port-descriptor.js";
import { withoutContinuationLineageColumn } from "./continuation-lineage-ddl.js";
import { agentEngineSchema } from "./openclaw-agent-db-engine.js";
import {
  AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { stateEngineSchema } from "./openclaw-state-db-engine.js";

const lineageTables = {
  agent: ["session_nodes", "transcript_events"],
  state: ["delivery_queue_entries", "subagent_runs"],
} as const;

function tableSql(sql: string, table: string, dialect: "postgres" | "sqlite"): string {
  const header =
    dialect === "postgres"
      ? `CREATE TABLE "${table}" (\n`
      : `CREATE TABLE IF NOT EXISTS ${table} (\n`;
  const start = sql.indexOf(header);
  expect(start, `${dialect} ${table}`).toBeGreaterThanOrEqual(0);
  return sql.slice(start, sql.indexOf("\n)", start));
}

function lineagePresence(descriptor: PortDescriptor, table: string, sqlite: boolean) {
  return {
    table: descriptor.tables
      .find(({ name }) => name === table)!
      .columns.some(({ name }) => name === "owner_lineage_id"),
    catalog: descriptor.expectedCatalog.some(
      (fact) =>
        fact.table === table &&
        fact.kind === "column" &&
        typeof fact.value === "object" &&
        fact.value !== null &&
        "name" in fact.value &&
        fact.value.name === "owner_lineage_id",
    ),
    preData: tableSql(descriptor.preData, table, "postgres").includes('"owner_lineage_id"'),
    sqlite: sqlite && tableSql(descriptor.sqlite, table, "sqlite").includes("owner_lineage_id"),
  };
}

it.each([
  { family: "agent", version: 48, load: loadAgentPortDescriptor, sqlite: true },
  {
    family: "agent",
    version: AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
    load: loadAgentPortDescriptor,
    sqlite: true,
  },
  {
    family: "agent",
    version: agentEngineSchema.version,
    load: loadAgentPortDescriptor,
    sqlite: true,
  },
  { family: "state", version: 42, load: loadStatePortDescriptor, sqlite: true },
  {
    family: "state",
    version: STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION,
    load: loadStatePortDescriptor,
    sqlite: true,
  },
  {
    family: "state",
    version: stateEngineSchema.version,
    load: loadStatePortDescriptor,
    sqlite: true,
  },
] as const)(
  "$family port descriptor $version lists owner_lineage_id only from the lineage version",
  async ({ family, version, load, sqlite }) => {
    const descriptor = await load(version);
    const lineage =
      version >=
      (family === "agent"
        ? AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION
        : STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION);
    expect(descriptor.version).toBe(version);
    for (const table of lineageTables[family]) {
      expect(lineagePresence(descriptor, table, sqlite), table).toEqual({
        table: lineage,
        catalog: lineage,
        preData: lineage,
        sqlite: sqlite && lineage,
      });
    }
  },
);

it.each([
  {
    family: "agent",
    engine: agentEngineSchema,
    lineage: AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  },
  {
    family: "state",
    engine: stateEngineSchema,
    lineage: STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  },
] as const)(
  "$family PostgreSQL ladder rebuilds pre-lineage layouts without owner_lineage_id",
  ({ family, engine, lineage }) => {
    const layout = (version: number): string =>
      version === engine.version
        ? engine.postgres!
        : (engine as StoreSchema).postgresMigrations!.find((step) => step.version === version + 1)!
            .fromSchema.postgres!;
    for (let version = lineage - 2; version <= engine.version; version++) {
      for (const table of lineageTables[family]) {
        expect(
          tableSql(layout(version), table, "postgres").includes('"owner_lineage_id"'),
          `${table} at ${version}`,
        ).toBe(version >= lineage);
      }
    }
  },
);

it.each(["postgres", "sqlite"] as const)(
  "strips a %s lineage column whatever follows it, and refuses a table without it",
  (dialect) => {
    const quote = (name: string) => (dialect === "postgres" ? `"${name}"` : name);
    const header = (table: string) =>
      dialect === "postgres"
        ? `CREATE TABLE "${table}" (\n`
        : `CREATE TABLE IF NOT EXISTS ${table} (\n`;
    const schema = [
      `${header("keyed")}  ${quote("id")} text NOT NULL,\n  ${quote("owner_lineage_id")} text,\n  PRIMARY KEY (${quote("id")})\n);`,
      `${header("trailing")}  ${quote("id")} text NOT NULL,\n  ${quote("owner_lineage_id")} text\n);`,
      `${header("plain")}  ${quote("id")} text NOT NULL\n);`,
    ].join("\n\n");
    const stripped = ["keyed", "trailing"].reduce(
      (sql, table) => withoutContinuationLineageColumn(sql, dialect, table, "owner_lineage_id"),
      schema,
    );
    expect(stripped).toBe(
      [
        `${header("keyed")}  ${quote("id")} text NOT NULL,\n  PRIMARY KEY (${quote("id")})\n);`,
        `${header("trailing")}  ${quote("id")} text NOT NULL\n);`,
        `${header("plain")}  ${quote("id")} text NOT NULL\n);`,
      ].join("\n\n"),
    );
    expect(withoutContinuationLineageColumn(schema, dialect, "absent", "owner_lineage_id")).toBe(
      schema,
    );
    expect(() =>
      withoutContinuationLineageColumn(schema, dialect, "plain", "owner_lineage_id"),
    ).toThrow(`Generated ${dialect} schema lacks plain.owner_lineage_id`);
  },
);
