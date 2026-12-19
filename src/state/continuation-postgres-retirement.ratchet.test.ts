import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadAgentPortDescriptor } from "../infra/database-engine/agent-port-descriptor.js";
import { loadStatePortDescriptor } from "../infra/database-engine/state-port-descriptor.js";
import {
  AGENT_CONTINUATION_POSTGRES_RETIRED_RELATIONS,
  AGENT_CONTINUATION_RETIRED_POSTGRES_SQL_SHA256,
  STATE_CONTINUATION_POSTGRES_RETIRED_RELATIONS,
  STATE_CONTINUATION_RETIRED_POSTGRES_SQL_SHA256,
} from "./continuation-postgres-retired-relations.js";
import { agentEngineSchema } from "./openclaw-agent-db-engine.js";
import {
  AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  AGENT_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION,
  STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  STATE_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { stateEngineSchema } from "./openclaw-state-db-engine.js";
import { agentContinuationRetiredPostgresRuntime } from "./postgres-schema.generated/agent-continuation-retired-runtime.js";
import { agentPostgresRuntime } from "./postgres-schema.generated/agent-runtime.js";
import { statePostgresRuntime } from "./postgres-schema.generated/runtime.js";
import { stateContinuationRetiredPostgresRuntime } from "./postgres-schema.generated/state-continuation-retired-runtime.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const codePointOrder = (names: readonly string[]) =>
  [...names].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const families = [
  {
    family: "agent",
    relations: AGENT_CONTINUATION_POSTGRES_RETIRED_RELATIONS,
    engine: agentEngineSchema,
    version: AGENT_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION,
    predecessor: AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
    frozenSql: agentContinuationRetiredPostgresRuntime.sql,
    frozenSha256: AGENT_CONTINUATION_RETIRED_POSTGRES_SQL_SHA256,
    frozenCatalog: agentContinuationRetiredPostgresRuntime.expectedCatalog,
    currentCatalog: agentPostgresRuntime.expectedCatalog,
    load: loadAgentPortDescriptor,
  },
  {
    family: "state",
    relations: STATE_CONTINUATION_POSTGRES_RETIRED_RELATIONS,
    engine: stateEngineSchema,
    version: STATE_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION,
    predecessor: STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION,
    frozenSql: [
      stateContinuationRetiredPostgresRuntime.eagerSql,
      ...stateContinuationRetiredPostgresRuntime.fragments.map((fragment) => fragment.sql),
    ].join("\n"),
    frozenSha256: STATE_CONTINUATION_RETIRED_POSTGRES_SQL_SHA256,
    frozenCatalog: stateContinuationRetiredPostgresRuntime.expectedCatalog,
    currentCatalog: statePostgresRuntime.expectedCatalog,
    load: loadStatePortDescriptor,
  },
] as const;

describe("continuation retirement ratchet (G0(g), S7, design v7b)", () => {
  it("fixes the removal sets cleared at 18:03Z, in code-point order", () => {
    expect([...AGENT_CONTINUATION_POSTGRES_RETIRED_RELATIONS]).toEqual([
      "agent_delivery_adoptions",
      "agent_delivery_leases",
      "agent_effect_operation_entries",
      "agent_effect_operations",
      "agent_effect_risk_decisions",
      "agent_fenced_turns",
      "agent_interrupted_obligation_dimensions",
      "agent_interrupted_obligations",
      "agent_pending_blocked_actions",
      "agent_staged_delivery_inputs",
      "agent_turn_effect_inventory",
      "session_transition_journal",
    ]);
    expect([...STATE_CONTINUATION_POSTGRES_RETIRED_RELATIONS]).toEqual([
      "continuation_fold_cohort_members",
      "continuation_fold_cohort_targets",
      "continuation_fold_cohorts",
      "continuation_payload_transfers",
      "continuation_records",
      "delivery_adoption_receipts",
      "session_owner_heads",
      "session_owner_lineage_edges",
      "session_owner_lineage_members",
      "session_owner_transition_intents",
    ]);
    for (const { relations } of families) {
      expect([...relations]).toEqual(codePointOrder(relations));
    }
    const kept = new Set(["session_recipient_authority"]);
    for (const { relations } of families) {
      expect(relations.filter((name) => kept.has(name))).toEqual([]);
    }
  });

  it.each(families)(
    "drops exactly the $family set in the retirement step and raises the floor to it",
    ({ engine, relations, version, predecessor }) => {
      const steps = engine.postgresMigrations!;
      const step = steps.find((candidate) => candidate.version === version)!;
      expect(steps.at(-1)).toBe(step);
      expect(engine.version).toBe(version);
      expect(step.minReader).toBe(version);
      const dropped = [...step.sql.matchAll(/DROP TABLE IF EXISTS ([^;]+);/gu)].flatMap((match) =>
        match[1]!.split(",").map((name) => name.trim().replaceAll('"', "")),
      );
      expect(dropped).toEqual([...relations]);
      expect(steps.find((candidate) => candidate.version === predecessor)).toBeDefined();
    },
  );

  it.each(families)(
    "freezes the $family relations' historical DDL outside the current schema",
    ({ relations, frozenSql, frozenSha256, frozenCatalog, currentCatalog, engine, version }) => {
      expect(sha256(frozenSql)).toBe(frozenSha256);
      const created = [...frozenSql.matchAll(/^CREATE TABLE "([^"]+)"/gmu)].map(
        (match) => match[1],
      );
      expect(codePointOrder(created as string[])).toEqual([...relations]);
      const frozenTables = new Set(frozenCatalog.map((fact) => fact.table));
      expect(codePointOrder([...frozenTables])).toEqual([...relations]);
      expect(currentCatalog.filter((fact) => frozenTables.has(fact.table))).toEqual([]);
      const step = engine.postgresMigrations!.find((candidate) => candidate.version === version)!;
      for (const relation of relations) {
        expect(step.schema.postgres).not.toContain(`CREATE TABLE "${relation}"`);
        expect(
          step.fromSchema.postgres +
            (step.fromSchema.postgresFragments ?? []).map((fragment) => fragment.sql).join("\n"),
        ).toContain(`CREATE TABLE "${relation}"`);
      }
      const keys = (catalog: readonly { table: string; kind: string; value: unknown }[]) =>
        catalog
          .filter((fact) => fact.kind === "foreignKey")
          .map((fact) => ({
            table: fact.table,
            target: (fact.value as { target: string }).target,
          }));
      for (const key of keys(currentCatalog)) {
        expect(frozenTables.has(key.target), `${key.table} -> ${key.target}`).toBe(false);
      }
      for (const key of keys(frozenCatalog)) {
        expect(frozenTables.has(key.target), `${key.table} -> ${key.target}`).toBe(true);
      }
    },
  );

  it.each(families)(
    "carries a $family predecessor backup descriptor and retains the set on SQLite sources",
    async ({ relations, load, predecessor, version, engine }) => {
      const step = engine.postgresMigrations!.find((candidate) => candidate.version === version)!;
      const backup = (await load(predecessor)) as Awaited<ReturnType<typeof load>>;
      expect(step.backup).toMatchObject({ version: predecessor });
      expect(backup.version).toBe(predecessor);
      const tables = new Set([
        ...backup.tables.map(({ name }) => name),
        ...(backup.fragments ?? []).flatMap((fragment) => fragment.tables.map(({ name }) => name)),
      ]);
      const catalog = new Set([
        ...backup.expectedCatalog.map((fact) => fact.table),
        ...(backup.fragments ?? []).flatMap((fragment) =>
          fragment.expectedCatalog.map((fact) => fact.table),
        ),
      ]);
      for (const relation of relations) {
        expect(tables.has(relation), relation).toBe(true);
        expect(catalog.has(relation), relation).toBe(true);
      }
      const current = await load();
      const currentTables = new Set([
        ...current.tables.map(({ name }) => name),
        ...(current.fragments ?? []).flatMap((fragment) => fragment.tables.map(({ name }) => name)),
      ]);
      for (const relation of relations) {
        expect(currentTables.has(relation), relation).toBe(false);
        expect(current.retainedSqliteTables).toContain(relation);
        expect(current.retainedSqliteTableRefusal?.(relation)).toBe(
          `This store holds continuation records in ${relation}, and continuation requires SQLite for now. Keep this family on SQLite.`,
        );
      }
      expect(current.retainedSqliteTableRefusal?.("not_continuation")).toBeUndefined();
    },
  );

  it("refuses the retirement in every production opener that migrates a PostgreSQL store", () => {
    const sites = execFileSync("git", ["grep", "-n", "openEngineStore({", "--", "src"], {
      cwd: repoRoot,
      encoding: "utf8",
    })
      .split("\n")
      .filter((line) => line && !/\.test\.ts:|test-support/u.test(line))
      .map((line) => line.split(":")[0]!);
    expect(codePointOrder(sites)).toEqual([
      "src/infra/database-engine/historical-index-ordering-port.ts",
      "src/infra/database-engine/state-port-descriptor.ts",
      "src/state/openclaw-agent-db-engine.ts",
      "src/state/openclaw-state-db-engine.ts",
      "src/state/openclaw-state-db-open.ts",
    ]);
    const read = (file: string) => fs.readFileSync(path.join(repoRoot, file), "utf8");
    // Callers that never migrate: an existing-version inspection or a schema without steps.
    const call = (file: string) => {
      const text = read(file);
      const start = text.indexOf("openEngineStore({");
      return text.slice(start, text.indexOf("});", start));
    };
    expect(call("src/state/openclaw-state-db-engine.ts")).toContain("existingVersion: true,");
    expect(call("src/infra/database-engine/state-port-descriptor.ts")).toContain(
      "existingVersion: sourceVersion !== OPENCLAW_STATE_SCHEMA_VERSION,",
    );
    expect(read("src/infra/database-engine/historical-index-ordering-port.ts")).not.toMatch(
      /postgresMigrations/u,
    );
    for (const [file, family, version, relations] of [
      [
        "src/state/openclaw-agent-db-engine.ts",
        "agent",
        "AGENT_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION",
        "AGENT_CONTINUATION_POSTGRES_RETIRED_RELATIONS",
      ],
      [
        "src/state/openclaw-state-db-open.ts",
        "state",
        "STATE_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION",
        "STATE_CONTINUATION_POSTGRES_RETIRED_RELATIONS",
      ],
    ] as const) {
      expect(read(file).replaceAll(/\s+/gu, " ")).toContain(
        `beforeMigrate: (${family === "agent" ? "db" : "database"}, fromVersion, sourceTables) => { if (fromVersion === ${version} - 1) { refuseContinuationRetirementUnlessEmpty(${family === "agent" ? "db" : "database"}, { family: "${family}", version: ${version}, relations: ${relations}, sourceTables, }); }`,
      );
    }
  });
});
