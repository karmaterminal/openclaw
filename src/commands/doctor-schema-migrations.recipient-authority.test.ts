// Continuation (karmaterminal): agent schema 49 is recipient authority on top of upstream's 48.
// Doctor's version phase must take upstream's 37-45 stores to 46 inside the declared backup scope,
// re-run as a no-op, and restore the exact predecessor. Stores below 43 are staged before optional
// pending-input first use: upstream's 43 scope names that AUTOINCREMENT table, so a present one
// takes a full image instead (#200533).
import fs, { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { inspectScopedMigrationSnapshot } from "../infra/sqlite-migration-scoped-snapshot.js";
import { withoutAgentActiveEventFacts } from "../state/openclaw-agent-active-event-facts-schema.js";
import { withoutAgentColdNavigation } from "../state/openclaw-agent-cold-navigation-schema.js";
import { withoutAgentCreationOperations } from "../state/openclaw-agent-creation-operations-schema.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { withAgentDatabaseMaintenanceLease } from "../state/openclaw-agent-db-maintenance-lease.js";
import { ensureOpenClawAgentDatabaseSchema } from "../state/openclaw-agent-db-schema.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { withoutAgentMemberAccess } from "../state/openclaw-agent-member-access-schema.js";
import { withoutAgentPendingInputEndings } from "../state/openclaw-agent-pending-input-endings-schema.js";
import {
  AGENT_TOOL_USAGE_SQL,
  withoutAgentToolUsage,
} from "../state/openclaw-agent-tool-usage-schema.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  getOpenClawStatePredecessorSchema,
  getOpenClawStateRuntimeSchema,
} from "../state/openclaw-state-schema-runtime.js";
import { resolveSchemaMigrationBackupTables } from "../state/schema-migration-backup-scope.js";
import { assertSqliteMigrationScopePreserved } from "../state/sqlite-migration-scope.test-support.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { restoreDoctorMigrationBackup } from "./doctor-migration-backup-restore.js";
import { prepareDoctorDatabaseMigrations } from "./doctor-schema-migrations.js";
import { withMaintenance } from "./doctor-schema-migrations.test-support.js";

/** Upstream's exact agent DDL (test/fixtures/sqlite/README.md), never the current schema. */
function readCapturedAgentSchema(version: number): string {
  return readFileSync(
    new URL(`../../test/fixtures/sqlite/openclaw-agent-schema-v${version}.sql`, import.meta.url),
    "utf8",
  );
}

function stageAgentDatabase(pathname: string, version: number) {
  fs.mkdirSync(path.dirname(pathname), { recursive: true });
  const database = new DatabaseSync(pathname);
  // Upstream's 37 and 38 predate its 39 transcript payload constraint, 40 receipt table, 41
  // active-event-facts companion, 42 tool usage, 43 pending-input endings, 44 member access and
  // 45 archive undo marker.
  const upstream45 = readCapturedAgentSchema(45);
  const upstream44 = readCapturedAgentSchema(44);
  const upstream43 = withoutAgentMemberAccess(upstream44);
  const upstream42 = withoutAgentPendingInputEndings(upstream43);
  const upstream41 = withoutAgentToolUsage(upstream42);
  const upstream40 = withoutAgentActiveEventFacts(upstream41);
  const upstream39 = withoutAgentCreationOperations(upstream40);
  database.exec(
    version < 39
      ? withoutAgentColdNavigation(upstream39)
      : version < 40
        ? upstream39
        : version < 41
          ? upstream40
          : version < 42
            ? upstream41
            : version < 43
              ? upstream42
              : version < 44
                ? upstream43
                : version < 45
                  ? upstream44
                  : upstream45,
  );
  if (version < 43) {
    database.exec("DROP TABLE session_pending_inputs");
  }
  database.exec(`
    PRAGMA user_version = ${version};
    INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
      VALUES ('primary', 'agent', ${version}, 'main', 1, 1);
    INSERT OR IGNORE INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);
    INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
      VALUES ('agent:main:main', 'kept', '{"sessionId":"kept","updatedAt":1}', 1);
    UPDATE session_nodes SET entry_valid = 1;
  `);
  return database;
}

function readStore(database: DatabaseSync) {
  const hasAuthority =
    database
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
      .get("session_recipient_authority") !== undefined;
  return {
    userVersion: database.prepare("PRAGMA user_version").get()?.user_version,
    schemaVersion: database
      .prepare("SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'")
      .get()?.schema_version,
    authority: hasAuthority
      ? database.prepare("SELECT * FROM session_recipient_authority ORDER BY session_key").all()
      : undefined,
    sessions: database.prepare("SELECT session_key, entry_json FROM session_nodes").all(),
    schema: database
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name")
      .all(),
  };
}

it.each([37, 38, 39, 40, 41, 42, 43, 44, 45])(
  "takes upstream's schema-%i agent store to 46 through Doctor, re-runs as a no-op, and restores it",
  async (version) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const stateDatabase = openOpenClawStateDatabase({ env: state.env });
      expect(stateDatabase.db.prepare("PRAGMA user_version").get()?.user_version).toBe(
        OPENCLAW_STATE_SCHEMA_VERSION,
      );
      const pathname = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
      using database = stageAgentDatabase(pathname, version);
      const original = readStore(database);
      const migration = {
        kind: "agent" as const,
        agentId: "main",
        path: pathname,
        foundVersion: version,
        supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      };
      const tables = resolveSchemaMigrationBackupTables(migration)!;
      expect(tables).toContain("session_recipient_authority");

      await withMaintenance(async () => {
        await assertSqliteMigrationScopePreserved(database, tables, async () => {
          const result = await prepareDoctorDatabaseMigrations({
            env: state.env,
            pendingMigrations: [migration],
            pendingDatabasePaths: [pathname],
            databasePaths: [pathname],
            agentDatabaseTargets: [
              { agentId: "main", path: pathname, realPath: pathname, source: "disk" },
            ],
          });
          expect(result.warnings).toEqual([]);
        });
      });
      await closeOpenClawAgentDatabasesAsync();

      const migrated = readStore(database);
      expect(migrated).toMatchObject({
        userVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
        schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
        authority: [],
        sessions: original.sessions,
      });
      expect(database.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(stateDatabase.db.prepare("PRAGMA user_version").get()?.user_version).toBe(
        OPENCLAW_STATE_SCHEMA_VERSION,
      );

      // Re-running the schema owner on the migrated store changes nothing.
      await withAgentDatabaseMaintenanceLease({ env: state.env }, async () => {
        ensureOpenClawAgentDatabaseSchema(database, {
          agentId: "main",
          path: pathname,
          env: state.env,
        });
        ensureOpenClawAgentDatabaseSchema(database, {
          agentId: "main",
          path: pathname,
          env: state.env,
        });
      });
      expect(readStore(database)).toEqual(migrated);

      // The declared-scope backup restores the predecessor exactly, without the authority table.
      const archive = fs
        .readdirSync(path.dirname(pathname))
        .find((name) => name.endsWith(".scoped.bak"));
      expect(archive).toBeDefined();
      const backupPath = path.join(path.dirname(pathname), archive!);
      expect(inspectScopedMigrationSnapshot(backupPath).tables.map((table) => table.name)).toEqual(
        tables,
      );
      await restoreDoctorMigrationBackup({ sourcePath: pathname, backupPath, env: state.env });
      using restored = new DatabaseSync(pathname, { readOnly: true });
      expect(readStore(restored)).toEqual(original);
    });
  },
);

it("takes a fleet fork-42 agent store to 49 inside the declared scoped backup and restores it", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    openOpenClawStateDatabase({ env: state.env });
    const pathname = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
    fs.mkdirSync(path.dirname(pathname), { recursive: true });
    using database = new DatabaseSync(pathname);
    database.exec(
      readFileSync(
        new URL("../../test/fixtures/sqlite/openclaw-agent-schema-fork-v42.sql", import.meta.url),
        "utf8",
      ),
    );
    database.exec("DROP TABLE session_pending_inputs");
    database.exec(`
      PRAGMA user_version = 42;
      INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
        VALUES ('primary', 'agent', 42, 'main', 1, 1);
      INSERT OR IGNORE INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);
      INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
        VALUES ('agent:main:main', 'kept', '{"sessionId":"kept","updatedAt":1}', 1);
      UPDATE session_nodes SET entry_valid = 1;
      INSERT INTO session_recipient_authority (session_key, epoch, created_at, updated_at)
        VALUES ('agent:main:main', '0195f1e0-1234-4abc-8def-0123456789ab', 1, 2);
    `);
    const original = readStore(database);
    const migration = {
      kind: "agent" as const,
      agentId: "main",
      path: pathname,
      foundVersion: 42,
      supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
    };
    const tables = resolveSchemaMigrationBackupTables(migration)!;
    expect(tables).toContain("agent_tool_usage");
    expect(tables).toContain("session_recipient_authority");

    await withMaintenance(async () => {
      await assertSqliteMigrationScopePreserved(database, tables, async () => {
        const result = await prepareDoctorDatabaseMigrations({
          env: state.env,
          pendingMigrations: [migration],
          pendingDatabasePaths: [pathname],
          databasePaths: [pathname],
          agentDatabaseTargets: [
            { agentId: "main", path: pathname, realPath: pathname, source: "disk" },
          ],
        });
        expect(result.warnings).toEqual([]);
      });
    });
    await closeOpenClawAgentDatabasesAsync();

    const migrated = readStore(database);
    expect(migrated).toMatchObject({
      userVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      authority: [
        {
          session_key: "agent:main:main",
          epoch: "0195f1e0-1234-4abc-8def-0123456789ab",
          created_at: 1,
          updated_at: 2,
        },
      ],
      sessions: original.sessions,
    });
    expect(
      database
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'agent_tool_usage'")
        .get(),
    ).toBeDefined();

    const archive = fs
      .readdirSync(path.dirname(pathname))
      .find((name) => name.endsWith(".scoped.bak"));
    expect(archive).toBeDefined();
    const backupPath = path.join(path.dirname(pathname), archive!);
    expect(inspectScopedMigrationSnapshot(backupPath).tables.map((table) => table.name)).toEqual(
      tables,
    );
    await restoreDoctorMigrationBackup({ sourcePath: pathname, backupPath, env: state.env });
    using restored = new DatabaseSync(pathname, { readOnly: true });
    expect(readStore(restored)).toEqual(original);
    expect(
      restored
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'agent_tool_usage'")
        .get(),
    ).toBeUndefined();
  });
});

function stageStateV41Database(statePath: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal", ".seal"]) {
    fs.rmSync(statePath + suffix, { force: true });
  }
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  using database = new DatabaseSync(statePath);
  database.exec(
    getOpenClawStateRuntimeSchema(
      { includeVersionLazyAdditiveTables: false, includeAgentDeletionJournal: false },
      getOpenClawStatePredecessorSchema(41),
    ),
  );
  database.exec(`
    PRAGMA user_version = 41;
    INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
      VALUES ('primary', 'global', 41, NULL, 1, 1);
    INSERT INTO config_machine_state (state_key, value_json, updated_at_ms)
      VALUES ('state.schema.contentVersion', '41', 1);
  `);
}

it("upgrades a real state-41 predecessor paired with a valid fork-42 agent store through Doctor", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const stateHandle = openOpenClawStateDatabase({ env: state.env });
    const statePath = stateHandle.path;
    const { closeOpenClawStateDatabaseAsync } = await import("../state/openclaw-state-db.js");
    await closeOpenClawStateDatabaseAsync();
    stageStateV41Database(statePath);

    const agentPath = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
    fs.mkdirSync(path.dirname(agentPath), { recursive: true });
    {
      using database = new DatabaseSync(agentPath);
      database.exec(
        readFileSync(
          new URL("../../test/fixtures/sqlite/openclaw-agent-schema-fork-v42.sql", import.meta.url),
          "utf8",
        ),
      );
      database.exec(`
        PRAGMA user_version = 42;
        INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
          VALUES ('primary', 'agent', 42, 'main', 1, 1);
        INSERT OR IGNORE INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);
        INSERT INTO session_recipient_authority (session_key, epoch, created_at, updated_at)
          VALUES ('agent:main:main', '0195f1e0-1234-4abc-8def-0123456789ab', 1, 2);
      `);
    }

    const stateMigration = {
      kind: "state" as const,
      path: statePath,
      foundVersion: 41,
      supportedVersion: OPENCLAW_STATE_SCHEMA_VERSION,
    };
    const agentMigration = {
      kind: "agent" as const,
      agentId: "main",
      path: agentPath,
      foundVersion: 42,
      supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
    };

    await withMaintenance(async () => {
      const result = await prepareDoctorDatabaseMigrations({
        env: state.env,
        pendingMigrations: [stateMigration, agentMigration],
        pendingDatabasePaths: [statePath, agentPath],
        databasePaths: [agentPath],
        agentDatabaseTargets: [
          { agentId: "main", path: agentPath, realPath: agentPath, source: "disk" },
        ],
      });
      expect(result.warnings).toEqual([]);
    });
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();

    using upgradedState = new DatabaseSync(statePath, { readOnly: true });
    expect(upgradedState.prepare("PRAGMA user_version").get()?.user_version).toBe(
      OPENCLAW_STATE_SCHEMA_VERSION,
    );
    using upgradedAgent = new DatabaseSync(agentPath, { readOnly: true });
    expect(upgradedAgent.prepare("PRAGMA user_version").get()?.user_version).toBe(
      OPENCLAW_AGENT_SCHEMA_VERSION,
    );
  });
});

it("refuses a mixed-lineage schema-42 agent store through Doctor before either DB changes", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const stateHandle = openOpenClawStateDatabase({ env: state.env });
    const statePath = stateHandle.path;
    const { closeOpenClawStateDatabaseAsync } = await import("../state/openclaw-state-db.js");
    await closeOpenClawStateDatabaseAsync();
    stageStateV41Database(statePath);

    const agentPath = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
    fs.mkdirSync(path.dirname(agentPath), { recursive: true });
    {
      using database = new DatabaseSync(agentPath);
      database.exec(
        readFileSync(
          new URL("../../test/fixtures/sqlite/openclaw-agent-schema-fork-v42.sql", import.meta.url),
          "utf8",
        ),
      );
      database.exec(AGENT_TOOL_USAGE_SQL);
      database.exec(`
        PRAGMA user_version = 42;
        INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
          VALUES ('primary', 'agent', 42, 'main', 1, 1);
        INSERT OR IGNORE INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);
        INSERT INTO session_recipient_authority (session_key, epoch, created_at, updated_at)
          VALUES ('agent:main:main', '0195f1e0-1234-4abc-8def-0123456789ab', 1, 2);
      `);
    }

    const stateBytes = fs.readFileSync(statePath);
    const agentBytes = fs.readFileSync(agentPath);
    const stateMigration = {
      kind: "state" as const,
      path: statePath,
      foundVersion: 41,
      supportedVersion: OPENCLAW_STATE_SCHEMA_VERSION,
    };
    const agentMigration = {
      kind: "agent" as const,
      agentId: "main",
      path: agentPath,
      foundVersion: 42,
      supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
    };

    await withMaintenance(async () => {
      await expect(
        prepareDoctorDatabaseMigrations({
          env: state.env,
          pendingMigrations: [stateMigration, agentMigration],
          pendingDatabasePaths: [statePath, agentPath],
          databasePaths: [agentPath],
          agentDatabaseTargets: [
            { agentId: "main", path: agentPath, realPath: agentPath, source: "disk" },
          ],
        }),
      ).rejects.toThrow(/ambiguous schema 42/u);
    });

    expect(fs.readFileSync(statePath)).toEqual(stateBytes);
    expect(fs.readFileSync(agentPath)).toEqual(agentBytes);
  });
});

it("inspects fork-v42 lineage on a private copy without mutating live WAL/SHM/hot-journal bytes before Doctor backup (C1)", async () => {
  const fork42Sql = fs.readFileSync(
    path.join(process.cwd(), "test/fixtures/sqlite/openclaw-agent-schema-fork-v42.sql"),
    "utf8",
  );
  const { prepareSqliteReadOnlyLocation } = await import("../infra/sqlite-snapshot-source.js");
  const { openNodeSqliteDatabase } = await import("../infra/node-sqlite.js");
  const { resolveAgentSchema42Lineage } =
    await import("../state/openclaw-agent-recipient-authority-schema.js");
  const { OPENCLAW_AGENT_SCHEMA_SQL } = await import("../state/openclaw-agent-schema.js");

  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const seedFork42 = (dbPath: string, journalMode: "WAL" | "DELETE") => {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const db = new DatabaseSync(dbPath);
      try {
        db.exec(`PRAGMA journal_mode = ${journalMode};`);
        db.exec(fork42Sql);
        db.exec(`
          PRAGMA user_version = 42;
          INSERT OR REPLACE INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
            VALUES ('primary', 'agent', 42, 'main', 1, 1);
          INSERT OR IGNORE INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);
          INSERT INTO session_recipient_authority (session_key, epoch, created_at, updated_at)
            VALUES ('agent:main:c1', '0195f1e0-1234-4abc-8def-0123456789ab', 1, 2);
        `);
      } finally {
        db.close();
      }
    };

    // Shape 1: WAL-mode main with NO companions -> lineage inspection creates NO -wal/-shm and leaves main bytes identical.
    const walNoComp = path.join(
      state.stateDir,
      "agents",
      "c1-wal-none",
      "agent",
      "openclaw-agent.sqlite",
    );
    seedFork42(walNoComp, "WAL");
    fs.rmSync(`${walNoComp}-wal`, { force: true });
    fs.rmSync(`${walNoComp}-shm`, { force: true });
    const walNoCompMainBefore = fs.readFileSync(walNoComp);
    const prep1 = await prepareSqliteReadOnlyLocation(walNoComp, { preserveSourceArtifacts: true });
    try {
      using db1 = openNodeSqliteDatabase(prep1.location, { readOnly: true });
      expect(resolveAgentSchema42Lineage(db1, walNoComp, 42, OPENCLAW_AGENT_SCHEMA_SQL)).toBe(
        "fork-42",
      );
    } finally {
      await prep1.cleanupAsync();
    }
    expect(fs.readFileSync(walNoComp)).toEqual(walNoCompMainBefore);
    expect(fs.existsSync(`${walNoComp}-wal`)).toBe(false);
    expect(fs.existsSync(`${walNoComp}-shm`)).toBe(false);

    // Shape 2: WAL-mode main with empty -wal + existing -shm -> main, -wal, and -shm bytes remain identical.
    const walWithShm = path.join(
      state.stateDir,
      "agents",
      "c1-wal-shm",
      "agent",
      "openclaw-agent.sqlite",
    );
    seedFork42(walWithShm, "WAL");
    fs.writeFileSync(`${walWithShm}-wal`, Buffer.alloc(0));
    fs.writeFileSync(`${walWithShm}-shm`, Buffer.alloc(32768, 0x5a));
    const walShmMainBefore = fs.readFileSync(walWithShm);
    const walShmWalBefore = fs.readFileSync(`${walWithShm}-wal`);
    const walShmShmBefore = fs.readFileSync(`${walWithShm}-shm`);
    const prep2 = await prepareSqliteReadOnlyLocation(walWithShm, {
      preserveSourceArtifacts: true,
    });
    try {
      using db2 = openNodeSqliteDatabase(prep2.location, { readOnly: true });
      expect(resolveAgentSchema42Lineage(db2, walWithShm, 42, OPENCLAW_AGENT_SCHEMA_SQL)).toBe(
        "fork-42",
      );
    } finally {
      await prep2.cleanupAsync();
    }
    expect(fs.readFileSync(walWithShm)).toEqual(walShmMainBefore);
    expect(fs.readFileSync(`${walWithShm}-wal`)).toEqual(walShmWalBefore);
    expect(fs.readFileSync(`${walWithShm}-shm`)).toEqual(walShmShmBefore);

    // Shape 3: Genuine hot rollback journal (-journal) with dirty-page spill and SQLite journal magic ->
    // direct read-only live open fails with SQLITE_READONLY_ROLLBACK (positive control),
    // Doctor does NOT touch live main + -journal bytes during lineage inspection (observed before and after),
    // and full Doctor migration reaches v49 with committed row intact and uncommitted rows rolled back.
    const SQLITE_ROLLBACK_JOURNAL_MAGIC = Buffer.from([
      0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7,
    ]);
    const hotJournal = path.join(
      state.stateDir,
      "agents",
      "main",
      "agent",
      "openclaw-agent.sqlite",
    );
    seedFork42(hotJournal, "DELETE");
    const writer = new DatabaseSync(hotJournal);
    writer.exec("PRAGMA cache_size = 2; PRAGMA synchronous = FULL;");
    writer.exec("BEGIN IMMEDIATE;");
    const payload = "x".repeat(2048);
    const insert = writer.prepare(
      "INSERT INTO session_recipient_authority (session_key, epoch, created_at, updated_at) VALUES (?, ?, 3, 4)",
    );
    for (let index = 0; index < 200; index += 1) {
      insert.run(`agent:main:uncommitted-${index}`, `${payload}-${index}`);
    }
    const hotMainCopy = fs.readFileSync(hotJournal);
    const hotJournalCopy = fs.readFileSync(`${hotJournal}-journal`);
    writer.exec("ROLLBACK;");
    writer.close();
    fs.writeFileSync(hotJournal, hotMainCopy);
    fs.writeFileSync(`${hotJournal}-journal`, hotJournalCopy);

    // Witness: the rollback journal header carries genuine SQLite rollback journal magic (not all-zero).
    expect(hotJournalCopy.length).toBeGreaterThan(512);
    expect(hotJournalCopy.subarray(0, 8)).toEqual(SQLITE_ROLLBACK_JOURNAL_MAGIC);

    // Positive control: a direct read-only open of the live hot-journal DB fails with SQLITE_READONLY_ROLLBACK (776).
    let liveReadError: unknown;
    try {
      using liveDb = openNodeSqliteDatabase(hotJournal, { readOnly: true });
      liveDb.prepare("SELECT name FROM sqlite_master LIMIT 1").all();
    } catch (error) {
      liveReadError = error;
    }
    expect(liveReadError).toBeDefined();
    expect(
      `${(liveReadError as { errcode?: number; errstr?: string; message?: string })?.errcode ?? ""} ${
        liveReadError instanceof Error ? liveReadError.message : String(liveReadError)
      }`,
    ).toMatch(/776|readonly|SQLITE_READONLY/iu);
    expect(fs.readFileSync(hotJournal)).toEqual(hotMainCopy);
    expect(fs.readFileSync(`${hotJournal}-journal`)).toEqual(hotJournalCopy);

    const prep3 = await prepareSqliteReadOnlyLocation(hotJournal, {
      preserveSourceArtifacts: true,
    });
    try {
      using db3 = openNodeSqliteDatabase(prep3.location, { readOnly: true });
      expect(resolveAgentSchema42Lineage(db3, hotJournal, 42, OPENCLAW_AGENT_SCHEMA_SQL)).toBe(
        "fork-42",
      );
    } finally {
      await prep3.cleanupAsync();
    }
    // Witness after snapshot lineage read: live main + hot -journal bytes (and magic) remain byte-identical.
    expect(fs.readFileSync(hotJournal)).toEqual(hotMainCopy);
    expect(fs.readFileSync(`${hotJournal}-journal`)).toEqual(hotJournalCopy);
    expect(fs.readFileSync(`${hotJournal}-journal`).subarray(0, 8)).toEqual(
      SQLITE_ROLLBACK_JOURNAL_MAGIC,
    );

    await withMaintenance(async () => {
      await prepareDoctorDatabaseMigrations({
        env: state.env,
        pendingMigrations: [
          {
            kind: "agent",
            agentId: "main",
            path: hotJournal,
            foundVersion: 42,
            supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
          },
        ],
        pendingDatabasePaths: [hotJournal],
        databasePaths: [hotJournal],
        agentDatabaseTargets: [
          { agentId: "main", path: hotJournal, realPath: hotJournal, source: "disk" },
        ],
      });
    });

    using migrated = new DatabaseSync(hotJournal, { readOnly: true });
    expect(migrated.prepare("PRAGMA user_version").get()).toEqual({
      user_version: OPENCLAW_AGENT_SCHEMA_VERSION,
    });
    expect(
      migrated
        .prepare("SELECT session_key FROM session_recipient_authority ORDER BY session_key")
        .all(),
    ).toEqual([{ session_key: "agent:main:c1" }]);
  });
});
