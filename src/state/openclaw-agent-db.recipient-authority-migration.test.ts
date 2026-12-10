import fs, { readFileSync } from "node:fs";
import path from "node:path";
// Recipient authority is the strict step after upstream's schema 47. SQLite's v47 DDL is byte
// identical to the captured v45 DDL because v46 and v47 change PostgreSQL search only.
import type { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../../test/helpers/temp-dir.js";
import { resolveSessionWorkStartBlock } from "../config/sessions/session-work-start.js";
import { sha256Hex } from "../infra/crypto-digest.js";
import { loadSqliteVecExtension } from "../infra/database-engine/sqlite-vec.js";
import { openNodeSqliteDatabase, requireNodeSqlite } from "../infra/node-sqlite.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { readSqliteUserVersion } from "../infra/sqlite-user-version.js";
import { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
import { withoutAgentColdNavigation } from "./openclaw-agent-cold-navigation-schema.js";
import { agentEngineSchema } from "./openclaw-agent-db-engine.js";
import { withAgentDatabaseMaintenanceLease } from "./openclaw-agent-db-maintenance-lease.js";
import { ensureSessionKeyContractSchemaInTransaction } from "./openclaw-agent-db-schema-helpers.js";
import {
  assertCurrentAgentSchemaMetadata,
  readExistingAgentSchemaMeta,
} from "./openclaw-agent-db-schema-read.js";
import { migrateSessionRecipientAuthorityInTransaction } from "./openclaw-agent-db-session-migrations.js";
import {
  closeOpenClawAgentDatabasesForTest,
  ensureOpenClawAgentDatabaseSchema,
  OPENCLAW_AGENT_SCHEMA_VERSION,
  openOpenClawAgentDatabase as openOpenClawAgentDatabaseRuntime,
  resolveOpenClawAgentSqlitePath,
} from "./openclaw-agent-db.js";
import { removeCanonicalValidationFromHistoricalAgentFixture } from "./openclaw-agent-db.test-support.js";
import {
  AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
  withoutSessionRecipientAuthoritySchema,
} from "./openclaw-agent-recipient-authority-schema.js";
import { materializeV21WorkerAgentDatabase } from "./openclaw-agent-schema-v21.test-support.js";
import { OPENCLAW_AGENT_SCHEMA_V24_SQL } from "./openclaw-agent-schema-v24.test-support.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";
import {
  assertOpenClawMigrationWitnessPreserved,
  captureOpenClawMigrationWitness,
} from "./openclaw-migration-witness.js";
import { AGENT_SEARCH_CASE_SCHEMA_VERSION } from "./openclaw-schema-versions.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";

const agentDbTempDirs: string[] = [];
let sharedStateDatabaseTemplatePath: string | undefined;

function createTempStateDir(): string {
  return makeTempDir(agentDbTempDirs, "openclaw-agent-db-");
}

function ensureSharedStateDatabaseTemplate(): string {
  if (sharedStateDatabaseTemplatePath) {
    return sharedStateDatabaseTemplatePath;
  }
  const stateDir = makeTempDir(agentDbTempDirs, "openclaw-agent-db-shared-state-");
  const env = { OPENCLAW_STATE_DIR: stateDir };
  const database = openOpenClawStateDatabase({ env });
  sharedStateDatabaseTemplatePath = database.path;
  closeOpenClawStateDatabaseForTest();
  return sharedStateDatabaseTemplatePath;
}

function materializeSharedStateDatabase(env: NodeJS.ProcessEnv | undefined): void {
  const stateDatabasePath = resolveOpenClawStateSqlitePath(env);
  if (!fs.existsSync(stateDatabasePath)) {
    // Agent schema tests own the per-agent database. Seed the shared registry
    // from one real closed database instead of rebuilding its full schema per case.
    fs.mkdirSync(path.dirname(stateDatabasePath), { recursive: true });
    fs.copyFileSync(ensureSharedStateDatabaseTemplate(), stateDatabasePath);
  }
}

function openOpenClawAgentDatabase(
  options: Parameters<typeof openOpenClawAgentDatabaseRuntime>[0],
) {
  materializeSharedStateDatabase(options.env);
  return openOpenClawAgentDatabaseRuntime(options);
}

async function migrateAndOpenLegacyAgentDatabaseForTest(
  options: Parameters<typeof openOpenClawAgentDatabase>[0],
) {
  // Prepare the unrelated registry before the real maintenance lease's acquisition budget.
  materializeSharedStateDatabase(options.env);
  const pathname = resolveOpenClawAgentSqlitePath(options);
  const { DatabaseSync } = requireNodeSqlite();
  const database = new DatabaseSync(pathname);
  try {
    await withAgentDatabaseMaintenanceLease({ env: options?.env }, async () =>
      ensureOpenClawAgentDatabaseSchema(database, options),
    );
  } finally {
    database.close();
  }
  return openOpenClawAgentDatabase(options);
}

/** Release DDL captured from exact upstream commits; never derived from the current schema. */
function readCapturedAgentSchema(name: string): string {
  return readFileSync(new URL(`../../test/fixtures/sqlite/${name}`, import.meta.url), "utf8");
}

const AUTHORITY = {
  sessionKey: "agent:main:retained-authority",
  epoch: "55555555-5555-4555-8555-555555555555",
};

const CAPTURED_SESSION = {
  sessionKey: "agent:main:captured",
  entryJson: JSON.stringify({ sessionId: "captured-session", updatedAt: 1 }),
};

/** Writes a closed agent database from historical DDL plus one settled session row. */
function stageAgentDatabase(env: NodeJS.ProcessEnv, ddl: string, version: number): string {
  materializeSharedStateDatabase(env);
  const databasePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env });
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const { DatabaseSync } = requireNodeSqlite();
  using database = new DatabaseSync(databasePath);
  database.exec(ddl);
  // A DDL file is schema only; live databases also hold the schema's seed rows.
  database.exec(`PRAGMA user_version = ${version};
    INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
    VALUES ('primary', 'agent', ${version}, 'main', 1, 1);
    INSERT OR IGNORE INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);`);
  database
    .prepare(
      "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, 1)",
    )
    .run(CAPTURED_SESSION.sessionKey, "captured-session", CAPTURED_SESSION.entryJson);
  database.exec("UPDATE session_nodes SET entry_valid = 1");
  return databasePath;
}

/**
 * Writes a schema-24 file from upstream's frozen released DDL. Upstream's steps 27–31 rebuild
 * tables, so a current database rolled back to 24 is not a schema 24 ever wrote.
 */
function stageSchema24AgentDatabase(env: NodeJS.ProcessEnv): string {
  return stageAgentDatabase(env, OPENCLAW_AGENT_SCHEMA_V24_SQL, 24);
}

function readSchemaMarkers(handle: EngineConnection) {
  const database = requireNativeSqliteDatabase(handle);
  return {
    userVersion: readSqliteUserVersion(database),
    schemaVersion: database
      .prepare("SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'")
      .get()?.schema_version,
  };
}

function hasRecipientAuthorityTable(handle: EngineConnection): boolean {
  return (
    requireNativeSqliteDatabase(handle)
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'session_recipient_authority'",
      )
      .get() !== undefined
  );
}

function readSchemaCatalog(database: DatabaseSync) {
  return database
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name, tbl_name")
    .all()
    .map((row) => {
      if (
        typeof row.type !== "string" ||
        typeof row.name !== "string" ||
        typeof row.tbl_name !== "string" ||
        (row.sql !== null && typeof row.sql !== "string")
      ) {
        throw new Error("SQLite catalog returned an invalid schema entry");
      }
      return {
        type: row.type,
        name: row.name,
        tbl_name: row.tbl_name,
        sqlHash: row.sql === null ? null : sha256Hex(row.sql),
      };
    });
}

function assertIndexesAndTriggersRetained(
  expected: ReturnType<typeof readSchemaCatalog>,
  actual: ReturnType<typeof readSchemaCatalog>,
): void {
  const actualByName = new Map(actual.map((entry) => [`${entry.type}:${entry.name}`, entry]));
  for (const entry of expected) {
    if (entry.type === "index" || entry.type === "trigger") {
      expect(
        actualByName.get(`${entry.type}:${entry.name}`),
        `missing or changed ${entry.type} ${entry.name}`,
      ).toEqual(entry);
    }
  }
}

afterAll(() => {
  cleanupTempDirs(agentDbTempDirs);
});

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
});

describe("openclaw agent database", () => {
  it("upgrades v18 embedded recipient authority without parsing Doctor-owned malformed rows", async () => {
    const stateDir = createTempStateDir();
    const env = { OPENCLAW_STATE_DIR: stateDir };
    // The frozen v21 schema carries no session_recipient_authority table.
    const databasePath = materializeV21WorkerAgentDatabase(stateDir);
    const validKey = "agent:worker-1:valid-authority";
    const malformedKey = "agent:worker-1:malformed-authority";
    const epoch = "11111111-1111-4111-8111-111111111111";
    const { DatabaseSync } = requireNodeSqlite();
    const legacy = new DatabaseSync(databasePath);
    removeCanonicalValidationFromHistoricalAgentFixture(legacy);
    legacy.exec(`
      PRAGMA user_version = 18;
      UPDATE schema_meta SET schema_version = 18 WHERE meta_key = 'primary';
    `);
    legacy
      .prepare(
        `INSERT INTO session_nodes (
           session_key, current_session_id, entry_json, entry_valid, updated_at
         ) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        validKey,
        "valid-session",
        JSON.stringify({
          sessionId: "valid-session",
          updatedAt: 10,
          recipientAuthorityEpoch: epoch,
        }),
        1,
        10,
      );
    legacy
      .prepare(
        `INSERT INTO session_nodes (
           session_key, current_session_id, entry_json, entry_valid, updated_at
         ) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(malformedKey, "malformed-session", "{malformed", -1, 20);
    legacy
      .prepare("UPDATE session_nodes SET entry_valid = ? WHERE session_key = ?")
      .run(1, validKey);
    legacy
      .prepare("UPDATE session_nodes SET entry_valid = ? WHERE session_key = ?")
      .run(-1, malformedKey);
    legacy.close();

    const migrated = await migrateAndOpenLegacyAgentDatabaseForTest({
      agentId: "worker-1",
      env,
    });

    expect(
      migrated.db
        .prepare(
          "SELECT session_key, entry_json, entry_valid FROM session_nodes WHERE session_key IN (?, ?) ORDER BY session_key",
        )
        .all(malformedKey, validKey),
    ).toEqual([
      { session_key: malformedKey, entry_json: "{malformed", entry_valid: -1 },
      {
        session_key: validKey,
        entry_json: JSON.stringify({ sessionId: "valid-session", updatedAt: 10 }),
        entry_valid: 1,
      },
    ]);
    expect(
      migrated.db
        .prepare("SELECT session_key, epoch FROM session_recipient_authority WHERE session_key = ?")
        .get(validKey),
    ).toEqual({ session_key: validKey, epoch });
  });

  // Upstream freezes its historical PostgreSQL schemas byte for byte; the authority statement must
  // leave with its blank-line separator or every predecessor carries a doubled one.
  it("derives every historical PostgreSQL schema without a doubled separator", () => {
    for (const migration of agentEngineSchema.postgresMigrations ?? []) {
      expect(migration.fromSchema.postgres, `schema ${migration.version - 1}`).not.toContain(
        "\n\n\n",
      );
    }
  });

  it("declares a strict PostgreSQL reader floor for the recipient-authority step", () => {
    const step = agentEngineSchema.postgresMigrations?.find(
      (migration) => migration.version === AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
    );
    expect(step?.minReader).toBe(AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION);
  });

  // Stores below recipient authority take lazy additive ensures; none may install it outside its
  // versioned step (Doctor's v16 repair refuses an unexpected table).
  it("installs only the session-key contract on a store that lacks it", () => {
    using database = openNodeSqliteDatabase(":memory:");
    ensureSessionKeyContractSchemaInTransaction(database);
    expect(
      database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all(),
    ).toEqual([{ name: "session_key_contract" }]);
  });

  it(`creates a fresh database at schema ${AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION} with recipient authority`, () => {
    const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
    const { db } = openOpenClawAgentDatabase({ agentId: "main", env });

    expect(OPENCLAW_AGENT_SCHEMA_VERSION).toBe(AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION);
    expect(readSchemaMarkers(db)).toEqual({
      userVersion: AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
      schemaVersion: AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
    });
    expect(hasRecipientAuthorityTable(db)).toBe(true);
    // Upstream's 40, 42, 43, 44 and 45 sit beneath recipient authority.
    for (const name of ["session_creation_operations", "agent_tool_usage"]) {
      expect(db.prepare("SELECT 1 AS n FROM sqlite_schema WHERE name = ?").get(name)).toEqual({
        n: 1,
      });
    }
    for (const [table, column] of [
      ["session_pending_inputs", "end_cause"],
      ["session_members", "access"],
      ["session_nodes", "archive_undo_marker"],
    ] as const) {
      expect(
        db.prepare("SELECT 1 AS n FROM pragma_table_info(?) WHERE name = ?").get(table, column),
      ).toEqual({ n: 1 });
    }
  });

  // Historical steps validate against upstream's exact text, so the current schema without the
  // authority table must be upstream's captured v47 layout, identical to the v45 SQLite DDL.
  it("derives upstream's captured SQLite layout by removing recipient authority", () => {
    expect(withoutSessionRecipientAuthoritySchema(OPENCLAW_AGENT_SCHEMA_SQL)).toBe(
      readCapturedAgentSchema("openclaw-agent-schema-v45.sql"),
    );
  });

  it("publishes a strict SQLite floor when the recipient-authority step crosses", async () => {
    const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
    const databasePath = stageAgentDatabase(
      env,
      readCapturedAgentSchema("openclaw-agent-schema-v45.sql"),
      AGENT_SEARCH_CASE_SCHEMA_VERSION,
    );
    {
      const { DatabaseSync } = requireNodeSqlite();
      using predecessor = new DatabaseSync(databasePath, { readOnly: true });
      expect(() =>
        assertCurrentAgentSchemaMetadata(
          readExistingAgentSchemaMeta(predecessor),
          "main",
          databasePath,
          AGENT_SEARCH_CASE_SCHEMA_VERSION,
        ),
      ).not.toThrow();
    }
    const migrated = await migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env });
    const metadata = readExistingAgentSchemaMeta(migrated.db);
    expect(
      migrated.db.prepare("SELECT min_reader FROM schema_meta WHERE meta_key = 'primary'").get(),
    ).toEqual({ min_reader: AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION });
    expect(() =>
      assertCurrentAgentSchemaMetadata(
        metadata,
        "main",
        databasePath,
        AGENT_SEARCH_CASE_SCHEMA_VERSION,
      ),
    ).toThrow();
    expect(() =>
      assertCurrentAgentSchemaMetadata(
        metadata,
        "main",
        databasePath,
        OPENCLAW_AGENT_SCHEMA_VERSION,
      ),
    ).not.toThrow();
  });

  it("migrates a schema-24 database that lacks recipient authority", async () => {
    const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
    const databasePath = stageSchema24AgentDatabase(env);

    // Ordinary runtime opens refuse the older schema; migration is Doctor-owned.
    expect(() => openOpenClawAgentDatabase({ agentId: "main", env })).toThrow(
      /openclaw doctor --fix/u,
    );
    closeOpenClawAgentDatabasesForTest();
    const { DatabaseSync } = requireNodeSqlite();
    const unchanged = new DatabaseSync(databasePath, { readOnly: true });
    try {
      expect(readSchemaMarkers(unchanged)).toEqual({ userVersion: 24, schemaVersion: 24 });
      expect(hasRecipientAuthorityTable(unchanged)).toBe(false);
    } finally {
      unchanged.close();
    }

    const migrated = await migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env });

    expect(readSchemaMarkers(migrated.db)).toEqual({
      userVersion: AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
      schemaVersion: AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
    });
    expect(
      migrated.db
        .prepare("SELECT name FROM pragma_table_info('session_recipient_authority') ORDER BY cid")
        .all(),
    ).toEqual([
      { name: "session_key" },
      { name: "epoch" },
      { name: "created_at" },
      { name: "updated_at" },
    ]);
    expect(migrated.db.prepare("SELECT * FROM session_recipient_authority").all()).toEqual([]);
    expect(migrated.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  // Upstream's 32-36 and 38 change only PostgreSQL. The exact captured SQLite v31 DDL is
  // therefore their 32-36 input, and v37 is the 37-38 input. Later steps run from these actual
  // predecessors, without inheriting v39's widened transcript CHECK or v44/v45 columns.
  it.each([32, 33, 34, 35, 36, 37, 38])(
    "adds recipient authority to upstream's schema-%i database",
    async (version) => {
      const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
      const priorSchema = readCapturedAgentSchema(
        version < 37 ? "openclaw-agent-schema-v31.sql" : "openclaw-agent-schema-v37.sql",
      );
      // The predecessor must be the bytes its historical SQLite writer emitted.
      expect(sha256Hex(priorSchema)).toBe(
        version < 37
          ? "57f4523156caf6b8446afbd95e0fede01f1c917771242cd05c61c1b48b7e157e"
          : "9ffa671518cafee606f88dd17bfdfa9792d9deece5f6773e3cae4de2c10fc84b",
      );
      stageAgentDatabase(env, priorSchema, version);

      const migrated = await migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env });

      expect(readSchemaMarkers(migrated.db)).toEqual({
        userVersion: AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
        schemaVersion: AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
      });
      expect(hasRecipientAuthorityTable(migrated.db)).toBe(true);
      expect(migrated.db.prepare("SELECT * FROM session_recipient_authority").all()).toEqual([]);
      expect(migrated.db.prepare("PRAGMA integrity_check").all()).toEqual([
        { integrity_check: "ok" },
      ]);
      expect(migrated.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(
        migrated.db
          .prepare("SELECT count(*) AS n FROM session_transcript_cold_archive_chunks")
          .get(),
      ).toEqual({ n: 0 });
    },
  );

  // Re-run safety: the step keeps rows when its table exists, imports a legacy epoch once, and
  // never lets a legacy epoch replace existing authority.
  it("applies the recipient-authority step twice to a migrated database with one effect", async () => {
    const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
    const databasePath = stageAgentDatabase(
      env,
      readCapturedAgentSchema("openclaw-agent-schema-v45.sql"),
      AGENT_SEARCH_CASE_SCHEMA_VERSION,
    );
    await migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env });
    closeOpenClawAgentDatabasesForTest();
    const { DatabaseSync } = requireNodeSqlite();
    using database = new DatabaseSync(databasePath);
    database
      .prepare(
        "INSERT INTO session_recipient_authority (session_key, epoch, created_at, updated_at) VALUES (?, ?, 1, 2)",
      )
      .run(AUTHORITY.sessionKey, AUTHORITY.epoch);
    database
      .prepare(
        "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, 2)",
      )
      .run(
        "agent:main:late-epoch",
        "late",
        JSON.stringify({
          sessionId: "late",
          updatedAt: 2,
          recipientAuthorityEpoch: "77777777-7777-4777-8777-777777777777",
        }),
      );
    // A legacy epoch for a key that already has authority must not replace it.
    database
      .prepare(
        "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, 3)",
      )
      .run(
        AUTHORITY.sessionKey,
        "retained",
        JSON.stringify({
          sessionId: "retained",
          updatedAt: 3,
          recipientAuthorityEpoch: "99999999-9999-4999-8999-999999999999",
        }),
      );
    const read = () => ({
      schema: database
        .prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name")
        .all(),
      authority: database
        .prepare("SELECT * FROM session_recipient_authority ORDER BY session_key")
        .all(),
      sessions: database
        .prepare(
          "SELECT session_key, entry_json, entry_valid FROM session_nodes ORDER BY session_key",
        )
        .all(),
    });
    const apply = () => {
      database.exec("BEGIN IMMEDIATE");
      migrateSessionRecipientAuthorityInTransaction(database);
      database.exec("COMMIT");
    };

    apply();
    const once = read();
    expect(once.authority).toEqual([
      expect.objectContaining({
        session_key: "agent:main:late-epoch",
        epoch: "77777777-7777-4777-8777-777777777777",
      }),
      { session_key: AUTHORITY.sessionKey, epoch: AUTHORITY.epoch, created_at: 1, updated_at: 2 },
    ]);
    expect(
      database
        .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
        .get(AUTHORITY.sessionKey),
    ).toEqual({ entry_json: JSON.stringify({ sessionId: "retained", updatedAt: 3 }) });
    apply();
    expect(read()).toEqual(once);
    expect(database.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
  });

  // Upstream's exact 39-45 DDL (test/fixtures/sqlite/README.md): each runs only its own later
  // upstream steps and then the authority step, and the witness keeps every retained row.
  it("adopts the fleet's fork-42 recipient authority while applying upstream 42–47", async () => {
    const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
    const databasePath = stageAgentDatabase(
      env,
      readCapturedAgentSchema("openclaw-agent-schema-fork-v42.sql"),
      42,
    );
    const { DatabaseSync } = requireNodeSqlite();
    const before = new DatabaseSync(databasePath);
    const tombstone = {
      reason: "delegated recovery sender authority is unavailable",
      recoveredSessionId: "successor-id",
      recoveredSessionKey: "agent:main:successor",
    };
    const retainedEntry = JSON.stringify({
      sessionId: "captured-session",
      updatedAt: 1,
      mainRestartRecovery: { cycleId: "old-cycle", tombstone },
    });
    before
      .prepare("UPDATE session_nodes SET entry_json = ? WHERE session_key = ?")
      .run(retainedEntry, CAPTURED_SESSION.sessionKey);
    before
      .prepare(
        "INSERT INTO session_recipient_authority (session_key, epoch, created_at, updated_at) VALUES (?, ?, 1, 2)",
      )
      .run(CAPTURED_SESSION.sessionKey, AUTHORITY.epoch);
    const counts = (database: InstanceType<typeof DatabaseSync>) => {
      const result: Record<string, unknown> = {};
      for (const row of database
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all()) {
        if (typeof row.name !== "string") {
          throw new Error("SQLite table catalog returned an invalid name");
        }
        const quotedName = row.name.replaceAll('"', '""');
        result[row.name] = database
          .prepare(`SELECT count(*) AS count FROM "${quotedName}"`)
          .get()?.count;
      }
      return result;
    };
    const original = counts(before);
    const originalCatalog = readSchemaCatalog(before);
    before.close();

    const migrated = await migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env });
    expect(readSchemaMarkers(migrated.db)).toEqual({ userVersion: 48, schemaVersion: 48 });
    expect(
      migrated.db.prepare("SELECT min_reader FROM schema_meta WHERE meta_key = 'primary'").get(),
    ).toEqual({ min_reader: 48 });
    expect(
      migrated.db
        .prepare(
          "SELECT session_key, epoch, created_at, updated_at FROM session_recipient_authority",
        )
        .all(),
    ).toEqual([
      {
        session_key: CAPTURED_SESSION.sessionKey,
        epoch: AUTHORITY.epoch,
        created_at: 1,
        updated_at: 2,
      },
    ]);
    expect(migrated.db.prepare("SELECT * FROM agent_tool_usage").all()).toEqual([]);
    expect(
      migrated.db
        .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
        .get(CAPTURED_SESSION.sessionKey),
    ).toEqual({ entry_json: retainedEntry });
    const persistedEntry = JSON.parse(
      String(
        migrated.db
          .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
          .get(CAPTURED_SESSION.sessionKey)?.entry_json,
      ),
    );
    expect(persistedEntry.mainRestartRecovery.tombstone).toEqual(tombstone);
    expect(resolveSessionWorkStartBlock(CAPTURED_SESSION.sessionKey, persistedEntry)?.reason).toBe(
      "restart_tombstone",
    );
    closeOpenClawAgentDatabasesForTest();
    const after = new DatabaseSync(databasePath, { readOnly: true });
    const finalCounts = counts(after);
    const finalCatalog = readSchemaCatalog(after);
    for (const [table, count] of Object.entries(original)) {
      expect(finalCounts[table], table).toBe(count);
    }
    // The deployed fork's definitions must survive byte for byte, including SQLite's
    // null-SQL autoindexes. The captured upstream v45 DDL includes every 42–47 SQLite step.
    assertIndexesAndTriggersRetained(originalCatalog, finalCatalog);
    using upstream = new DatabaseSync(":memory:");
    upstream.exec(readCapturedAgentSchema("openclaw-agent-schema-v45.sql"));
    assertIndexesAndTriggersRetained(readSchemaCatalog(upstream), finalCatalog);
    after.close();
    const repeated = await migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env });
    expect(readSchemaMarkers(repeated.db)).toEqual({ userVersion: 48, schemaVersion: 48 });
    expect(counts(requireNativeSqliteDatabase(repeated.db))).toEqual(finalCounts);
    expect(readSchemaCatalog(requireNativeSqliteDatabase(repeated.db))).toEqual(finalCatalog);
    expect(
      repeated.db
        .prepare("SELECT epoch FROM session_recipient_authority WHERE session_key = ?")
        .get(CAPTURED_SESSION.sessionKey),
    ).toEqual({ epoch: AUTHORITY.epoch });
  });

  it("preserves a fork-42 vec0 table and its shadows through migration and reopen", async () => {
    const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
    const databasePath = stageAgentDatabase(
      env,
      readCapturedAgentSchema("openclaw-agent-schema-fork-v42.sql"),
      42,
    );
    const { DatabaseSync } = requireNodeSqlite();
    const openWithVec = async (readOnly = false) => {
      const database = new DatabaseSync(databasePath, { readOnly, allowExtension: true });
      const loaded = await loadSqliteVecExtension({ db: database });
      if (!loaded.ok) {
        database.close();
        throw new Error(`sqlite-vec fixture cannot load: ${loaded.error}`);
      }
      return database;
    };
    const vecCatalog = (database: DatabaseSync) =>
      readSchemaCatalog(database).filter(
        (entry) =>
          entry.name === "memory_index_chunks_vec" ||
          entry.name.startsWith("memory_index_chunks_vec_"),
      );
    const shadowCounts = (database: DatabaseSync) =>
      Object.fromEntries(
        database
          .prepare("PRAGMA table_list")
          .all()
          .filter(
            (row) =>
              row.type === "shadow" &&
              typeof row.name === "string" &&
              row.name.startsWith("memory_index_chunks_vec_"),
          )
          .flatMap((row) => {
            if (typeof row.name !== "string") {
              return [];
            }
            const name = row.name;
            return [
              [
                name,
                database
                  .prepare(`SELECT count(*) AS count FROM "${name.replaceAll('"', '""')}"`)
                  .get()?.count,
              ],
            ];
          }),
      );
    const before = await openWithVec();
    before.exec(
      "CREATE VIRTUAL TABLE memory_index_chunks_vec USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3])",
    );
    before
      .prepare("INSERT INTO memory_index_chunks_vec (id, embedding) VALUES (?, ?)")
      .run("retained-vector", "[1, 2, 3]");
    const originalCatalog = vecCatalog(before);
    const originalShadows = shadowCounts(before);
    expect(originalCatalog.length).toBeGreaterThan(1);
    expect(Object.keys(originalShadows).length).toBeGreaterThan(0);
    before.close();

    const migrating = await openWithVec();
    try {
      await withAgentDatabaseMaintenanceLease({ env }, async () =>
        ensureOpenClawAgentDatabaseSchema(migrating, { agentId: "main", env }),
      );
    } finally {
      migrating.close();
    }
    const assertVecPreserved = (database: DatabaseSync) => {
      expect(vecCatalog(database)).toEqual(originalCatalog);
      expect(shadowCounts(database)).toEqual(originalShadows);
      expect(
        database.prepare("SELECT count(*) AS count FROM memory_index_chunks_vec").get(),
      ).toEqual({
        count: 1,
      });
    };
    const verify = async () => {
      using reopened = await openWithVec(true);
      expect(readSqliteUserVersion(reopened)).toBe(48);
      assertVecPreserved(reopened);
      expect(
        reopened
          .prepare("SELECT id FROM memory_index_chunks_vec WHERE embedding MATCH ? AND k = 1")
          .all("[1, 2, 3]"),
      ).toEqual([{ id: "retained-vector" }]);
      expect(reopened.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    };
    await verify();

    // A schema-equivalent recreation loses rows and changes shadow facts; the witness rejects it.
    const dropped = await openWithVec();
    dropped.exec("DROP TABLE memory_index_chunks_vec");
    dropped.exec(
      "CREATE VIRTUAL TABLE memory_index_chunks_vec USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3])",
    );
    expect(() => assertVecPreserved(dropped)).toThrow();
    dropped.close();
  });

  it("detects a fork trigger dropped inside the bridge maintenance lease", async () => {
    const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
    const databasePath = stageAgentDatabase(
      env,
      readCapturedAgentSchema("openclaw-agent-schema-fork-v42.sql"),
      42,
    );
    const { DatabaseSync } = requireNodeSqlite();
    using database = new DatabaseSync(databasePath);
    const originalCatalog = readSchemaCatalog(database);
    await withAgentDatabaseMaintenanceLease({ env }, async () => {
      ensureOpenClawAgentDatabaseSchema(database, { agentId: "main", env });
      database.exec("DROP TRIGGER standing_intents_fts_after_insert");
    });
    expect(() =>
      assertIndexesAndTriggersRetained(originalCatalog, readSchemaCatalog(database)),
    ).toThrow(/missing or changed trigger standing_intents_fts_after_insert/u);
  });

  it.each([
    {
      shape: "neither schema-42 table",
      ddl: () => readCapturedAgentSchema("openclaw-agent-schema-v41.sql"),
      refusal: /ambiguous schema 42/u,
    },
    {
      shape: "both schema-42 tables",
      ddl: () =>
        readCapturedAgentSchema("openclaw-agent-schema-fork-v42.sql") +
        "\nCREATE TABLE agent_tool_usage (tool_key TEXT PRIMARY KEY, usage REAL, updated_at INTEGER) STRICT;",
      refusal: /ambiguous schema 42/u,
    },
    {
      shape: "drifted recipient-authority columns",
      ddl: () =>
        readCapturedAgentSchema("openclaw-agent-schema-fork-v42.sql").replace(
          "epoch TEXT NOT NULL,",
          "epoch BLOB NOT NULL,",
        ),
      refusal: /noncanonical fork-42 recipient-authority table/u,
    },
  ])(
    "refuses ambiguous fork/upstream 42 with $shape before any file write",
    async ({ ddl, refusal }) => {
      const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
      const databasePath = stageAgentDatabase(env, ddl(), 42);
      const bytes = fs.readFileSync(databasePath);
      await expect(
        migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env }),
      ).rejects.toThrow(refusal);
      expect(fs.readFileSync(databasePath)).toEqual(bytes);
    },
  );

  it("rolls back upstream steps when a fork-42 pending input cannot migrate", async () => {
    const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
    const databasePath = stageAgentDatabase(
      env,
      readCapturedAgentSchema("openclaw-agent-schema-fork-v42.sql"),
      42,
    );
    const { DatabaseSync } = requireNodeSqlite();
    const database = new DatabaseSync(databasePath);
    database
      .prepare(
        "INSERT INTO session_windows (session_id, session_key, created_at, updated_at) VALUES (?, ?, 1, 1)",
      )
      .run("captured-session", CAPTURED_SESSION.sessionKey);
    database
      .prepare(
        `INSERT INTO session_pending_inputs
         (input_id, session_key, session_id, idempotency_key, run_id, request_hash,
          message_json, lifecycle_generation, state, accepted_at)
         VALUES ('input', ?, 'captured-session', 'idempotency', 'run', 'hash',
                 '{broken', 'generation', 'cancelled', 1)`,
      )
      .run(CAPTURED_SESSION.sessionKey);
    database
      .prepare(
        "INSERT INTO session_recipient_authority (session_key, epoch, created_at, updated_at) VALUES (?, ?, 1, 2)",
      )
      .run(CAPTURED_SESSION.sessionKey, AUTHORITY.epoch);
    const originalCatalog = readSchemaCatalog(database);
    database.close();

    await expect(
      migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env }),
    ).rejects.toThrow(/malformed JSON/u);

    using after = new DatabaseSync(databasePath, { readOnly: true });
    expect(readSchemaCatalog(after)).toEqual(originalCatalog);
    expect(readSqliteUserVersion(after)).toBe(42);
    expect(after.prepare("SELECT schema_version FROM schema_meta").get()).toEqual({
      schema_version: 42,
    });
    expect(
      after.prepare("SELECT name FROM sqlite_schema WHERE name = 'agent_tool_usage'").get(),
    ).toBeUndefined();
    expect(
      after
        .prepare(
          "SELECT name FROM pragma_table_info('session_pending_inputs') WHERE name = 'end_cause'",
        )
        .get(),
    ).toBeUndefined();
    expect(
      after
        .prepare("SELECT epoch FROM session_recipient_authority WHERE session_key = ?")
        .get(CAPTURED_SESSION.sessionKey),
    ).toEqual({ epoch: AUTHORITY.epoch });
  });

  it.each([39, 40, 41, 42, 43, 44, 45])(
    "migrates upstream's captured schema-%i database through the authority step",
    async (version) => {
      const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
      const databasePath = stageAgentDatabase(
        env,
        readCapturedAgentSchema(`openclaw-agent-schema-v${version}.sql`),
        version,
      );
      const witness = () => {
        const { DatabaseSync } = requireNodeSqlite();
        using database = new DatabaseSync(databasePath, { readOnly: true });
        return captureOpenClawMigrationWitness(database, { role: "agent", agentId: "main" });
      };
      const original = witness();

      const migrated = await migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env });

      expect(readSchemaMarkers(migrated.db)).toEqual({
        userVersion: AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
        schemaVersion: AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
      });
      expect(migrated.db.prepare("SELECT * FROM session_recipient_authority").all()).toEqual([]);
      expect(
        migrated.db
          .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
          .get(CAPTURED_SESSION.sessionKey),
      ).toEqual({ entry_json: CAPTURED_SESSION.entryJson });
      expect(migrated.db.prepare("PRAGMA integrity_check").all()).toEqual([
        { integrity_check: "ok" },
      ]);
      expect(migrated.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      closeOpenClawAgentDatabasesForTest();
      expect(() => assertOpenClawMigrationWitnessPreserved(original, witness())).not.toThrow();
    },
  );

  // A current database crosses no step: the owner re-runs without touching authority or sessions.
  it("leaves a current recipient-authority database unchanged", async () => {
    const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
    openOpenClawAgentDatabase({ agentId: "main", env });
    closeOpenClawAgentDatabasesForTest();
    const { DatabaseSync } = requireNodeSqlite();
    using database = new DatabaseSync(resolveOpenClawAgentSqlitePath({ agentId: "main", env }));
    database
      .prepare(
        "INSERT INTO session_recipient_authority (session_key, epoch, created_at, updated_at) VALUES (?, ?, 1, 2)",
      )
      .run(AUTHORITY.sessionKey, AUTHORITY.epoch);
    database
      .prepare(
        "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, 1)",
      )
      .run(CAPTURED_SESSION.sessionKey, "captured-session", CAPTURED_SESSION.entryJson);
    database.exec("UPDATE session_nodes SET entry_valid = 1");
    const read = () => ({
      markers: readSchemaMarkers(database),
      schema: database
        .prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name")
        .all(),
      authority: database.prepare("SELECT * FROM session_recipient_authority").all(),
      sessions: database
        .prepare("SELECT session_key, entry_json, entry_valid FROM session_nodes")
        .all(),
    });
    const before = read();
    expect(before.markers).toEqual({
      userVersion: AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
      schemaVersion: AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
    });

    await migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env });

    expect(read()).toEqual(before);
  });

  // Recipient authority adds no shape classifier: a marker above the shape its database holds is
  // refused by that version's own upstream schema check, before the authority step or any write.
  it.each([
    {
      shape: "a 39 holding upstream's 38 transcript payload CHECK",
      version: 39,
      ddl: () =>
        withoutAgentColdNavigation(readCapturedAgentSchema("openclaw-agent-schema-v39.sql")),
      refusal: /transcript_events/u,
    },
    {
      shape: "a 41 holding upstream's 40",
      version: 41,
      ddl: () => readCapturedAgentSchema("openclaw-agent-schema-v40.sql"),
      refusal: /session_transcript_active_event_facts/u,
    },
    {
      shape: "a 43 holding upstream's 42",
      version: 43,
      ddl: () => readCapturedAgentSchema("openclaw-agent-schema-v42.sql"),
      refusal: /session_pending_inputs/u,
    },
    {
      shape: "a 44 holding upstream's 43",
      version: 44,
      ddl: () => readCapturedAgentSchema("openclaw-agent-schema-v43.sql"),
      refusal: /session_members/u,
    },
    {
      shape: "a 45 holding upstream's 44",
      version: 45,
      ddl: () => readCapturedAgentSchema("openclaw-agent-schema-v44.sql"),
      refusal: /session_nodes/u,
    },
  ])("refuses $shape before any write", async ({ version, ddl, refusal }) => {
    const env = { OPENCLAW_STATE_DIR: createTempStateDir() };
    const databasePath = stageAgentDatabase(env, ddl(), version);
    const read = () => {
      const { DatabaseSync } = requireNodeSqlite();
      using database = new DatabaseSync(databasePath, { readOnly: true });
      return {
        markers: readSchemaMarkers(database),
        schema: database
          .prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name")
          .all(),
        authority: hasRecipientAuthorityTable(database),
      };
    };
    const before = read();

    await expect(
      migrateAndOpenLegacyAgentDatabaseForTest({ agentId: "main", env }),
    ).rejects.toThrow(refusal);

    expect(read()).toEqual(before);
    expect(before).toMatchObject({ markers: { userVersion: version }, authority: false });
  });
});
