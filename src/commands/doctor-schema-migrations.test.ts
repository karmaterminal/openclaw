import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as sqlite from "../infra/node-sqlite.js";
import {
  readSqliteCleanCloseSeal,
  writeSqliteCleanCloseSeal,
} from "../infra/sqlite-clean-close-seal.js";
import { readSqliteDatabaseIntegrityVerification } from "../infra/sqlite-database-admission.js";
import * as integrityWorker from "../infra/sqlite-integrity-worker.js";
import { inspectScopedMigrationSnapshot } from "../infra/sqlite-migration-scoped-snapshot.js";
import * as readOnlyWorker from "../infra/sqlite-readonly-worker.js";
import { prepareAgentDatabaseMigrationDiscovery } from "../infra/state-migrations.media-persistence-targets.js";
import { migrateLegacyMediaPersistence } from "../infra/state-migrations.media-persistence.js";
import { readUpdateDatabaseGenerations } from "../infra/update-database-generations.js";
import { createUpdateDoctorDatabaseWriteCapture } from "../infra/update-doctor-result.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { withAgentDatabaseMaintenanceLease } from "../state/openclaw-agent-db-maintenance-lease.js";
import * as agentSchema from "../state/openclaw-agent-db-schema.js";
import { getOpenClawAgentDatabaseValidationForTransfer } from "../state/openclaw-agent-db-validation-cache.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import * as outboxSequenceMigration from "../state/openclaw-agent-outbox-sequence-migration.js";
import { getOpenClawAgentMigrationSchema } from "../state/openclaw-agent-schema-history.js";
import { OPENCLAW_AGENT_SCHEMA_V24_SQL } from "../state/openclaw-agent-schema-v24.test-support.js";
import { OPENCLAW_AGENT_SCHEMA_V26_SQL } from "../state/openclaw-agent-schema-v25.test-support.js";
import { preflightOpenClawDatabaseSchemas } from "../state/openclaw-database-preflight.js";
import { sqliteDatabaseSealSchemaFor } from "../state/openclaw-database-seal-schema.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import { ensureGitHubPublicationSchema } from "../state/openclaw-state-db-schema-additive.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { restorePreTemplateStateIdentifiersForTest } from "../state/openclaw-state-schema.test-support.js";
import { resolveSchemaMigrationBackupTables } from "../state/schema-migration-backup-scope.js";
import { assertSqliteMigrationScopePreserved } from "../state/sqlite-migration-scope.test-support.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { assertDoctorMaintenanceReady } from "./doctor-maintenance-inspection.js";
import { restoreDoctorMigrationBackup } from "./doctor-migration-backup-restore.js";
import {
  prepareDoctorDatabaseMigrations,
  restoreAmbiguousPairRollbackForDoctor,
} from "./doctor-schema-migrations.js";
import { withMaintenance } from "./doctor-schema-migrations.test-support.js";

function openLegacyDatabase(pathname: string, version: 24 | 26 = 26, agentId = "main") {
  fs.mkdirSync(path.dirname(pathname), { recursive: true });
  const database = new DatabaseSync(pathname);
  database.exec(version === 24 ? OPENCLAW_AGENT_SCHEMA_V24_SQL : OPENCLAW_AGENT_SCHEMA_V26_SQL);
  database.exec(`PRAGMA user_version = ${version}`);
  database
    .prepare(`INSERT INTO schema_meta
    (meta_key, role, schema_version, agent_id, created_at, updated_at)
    VALUES ('primary', 'agent', ?, ?, 1, 1)`)
    .run(version, agentId);
  return database;
}

function failVersionRunner(pathname: string) {
  const migrate = outboxSequenceMigration.migrateOutboxEnqueueSequenceInTransaction;
  const failing = fs.realpathSync(pathname);
  return vi
    .spyOn(outboxSequenceMigration, "migrateOutboxEnqueueSequenceInTransaction")
    .mockImplementation((database) => {
      if (database.location() === failing) {
        throw new Error("synthetic version runner failure");
      }
      return migrate(database);
    });
}

function migrationParams(
  env: NodeJS.ProcessEnv,
  pendingMigrations: (NonNullable<
    Parameters<typeof prepareDoctorDatabaseMigrations>[0]["pendingMigrations"]
  >[number] & { agentId: string })[],
) {
  const paths = pendingMigrations.map(({ path: pathname }) => pathname);
  return {
    env,
    pendingMigrations,
    pendingDatabasePaths: paths,
    databasePaths: paths,
    agentDatabaseTargets: pendingMigrations.map(({ agentId, path: pathname }) => ({
      agentId,
      path: pathname,
      realPath: pathname,
      source: "disk" as const,
    })),
  };
}

it("attributes version and additive schema preparation before admitting retained readers", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const sharedPath = openOpenClawStateDatabase({ env: state.env }).path;
    await closeOpenClawStateDatabaseAsync();
    const pathname = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
    {
      using database = openLegacyDatabase(pathname);
      database.exec("PRAGMA journal_mode = WAL; ALTER TABLE session_nodes DROP COLUMN project_id");
    }
    const warnings: string[] = [];
    const generations = readUpdateDatabaseGenerations([sharedPath, pathname]);
    const capture = createUpdateDoctorDatabaseWriteCapture(generations, {
      env: state.env,
      signal: new AbortController().signal,
      warn: (message) => warnings.push(message),
    })!;
    await withMaintenance(async () => {
      await capture.admit();
      await capture.run(async () => {
        const synchronous = vi.spyOn(readOnlyWorker, "runSqliteReadOnlyWorkerSync");
        try {
          const result = await prepareDoctorDatabaseMigrations(
            migrationParams(state.env, [
              {
                kind: "agent",
                agentId: "main",
                path: pathname,
                foundVersion: 26,
                supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
              },
            ]),
          );
          expect(result.warnings).toEqual([]);
          expect(
            synchronous.mock.calls.filter(
              ([source]) => source === pathname || source === sharedPath,
            ),
          ).toEqual([]);
        } finally {
          synchronous.mockRestore();
        }
        using reader = new DatabaseSync(pathname, { readOnly: true });
        expect(reader.prepare("SELECT project_id FROM session_nodes").all()).toEqual([]);
        const admitted = openOpenClawAgentDatabase({
          agentId: "main",
          path: pathname,
          env: state.env,
        });
        expect(admitted.db.prepare("SELECT project_id FROM session_nodes").all()).toEqual([]);
        await closeOpenClawAgentDatabasesAsync();
      });
      await capture.settle();
    });
    expect(warnings).toEqual([]);
    expect(capture.receipt).toMatchObject({ unchanged: true, fromGenerations: generations });
  });
});

it.each(["sealed", "wal", "expired", "failed", "restored"] as const)(
  "keeps a clean-close seal's full verification only across a committed Doctor version step (%s)",
  async (source) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      // Donor facts from a current clean close; only their full-verification entry is carried.
      const donor = openOpenClawAgentDatabase({ agentId: "donor", env: state.env }).path;
      closeOpenClawAgentDatabasesForTest();
      await closeOpenClawStateDatabaseAsync();
      const seal = readSqliteCleanCloseSeal(donor, fs.statSync(donor, { bigint: true }))!;
      const verifiedAt =
        source === "expired" ? Date.now() - 8 * 24 * 60 * 60 * 1_000 : seal.verifiedAt;
      const migration = {
        kind: "agent" as const,
        agentId: "main",
        path: state.statePath("agents", "main", "agent", "openclaw-agent.sqlite"),
        foundVersion: 26,
        supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      };
      const broken = {
        ...migration,
        agentId: "broken",
        path: state.statePath("agents", "broken", "agent", "openclaw-agent.sqlite"),
      };
      const migrations = source === "restored" ? [migration, broken] : [migration];
      for (const target of migrations) {
        using database = openLegacyDatabase(target.path, 26, target.agentId);
        // Every migration table supports scoped recovery without pending-input storage.
        database.exec("DROP TABLE session_pending_inputs");
      }
      using failure =
        source === "failed" || source === "restored"
          ? failVersionRunner(source === "failed" ? migration.path : broken.path)
          : undefined;
      // The prior release's clean close of these v26 bytes.
      writeSqliteCleanCloseSeal(
        migration.path,
        "prior",
        fs.statSync(migration.path, { bigint: true }),
        {
          verifiedAt,
          facts: String(seal.facts)
            .replace(/"userVersion":\d+/u, '"userVersion":26')
            .replace(
              `["sqlite.full-verification",false,${seal.verifiedAt}]`,
              `["sqlite.full-verification",false,${verifiedAt}]`,
            ),
          identity: { ...sqliteDatabaseSealSchemaFor("agent")!.identity, schema: "prior" },
        },
      );
      if (source === "wal") {
        // Frames the seal does not cover: the prior process did not checkpoint cleanly.
        fs.writeFileSync(`${migration.path}-wal`, "uncheckpointed");
      }
      await withMaintenance(async () => {
        const prepared = prepareDoctorDatabaseMigrations(migrationParams(state.env, migrations));
        if (source === "sealed" || source === "wal" || source === "expired") {
          expect((await prepared).warnings).toEqual([]);
        } else {
          await expect(prepared).rejects.toThrow(/synthetic version runner failure/);
        }
      });
      expect(failure?.mock.calls.length ?? 0).toBe(failure ? migrations.length : 0);
      if (source === "restored") {
        const archive = fs
          .readdirSync(path.dirname(migration.path))
          .find((name) => name.endsWith(".scoped.bak"))!;
        await restoreDoctorMigrationBackup({
          sourcePath: migration.path,
          backupPath: path.join(path.dirname(migration.path), archive),
          env: state.env,
        });
      }
      // Backup revokes the source seal; only a committed step on these bytes keeps its time.
      expect(readSqliteDatabaseIntegrityVerification(migration.path)).toEqual(
        source === "sealed" ? { verifiedAt } : undefined,
      );
    });
  },
);

it.each([
  { version: 24, check: undefined },
  { version: 24, check: "full" },
  { version: 26, check: undefined },
  { version: 26, check: "full" },
] as const)(
  "uses the requested upgrade integrity coverage before changing schema v$version ($check)",
  async ({ version, check }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      openOpenClawStateDatabase({ env: state.env });
      const pathname = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
      {
        using database = openLegacyDatabase(pathname, version);
        database.exec(`
          DROP INDEX idx_agent_cache_updated;
          CREATE INDEX idx_agent_cache_updated ON cache_entries(scope, key, updated_at);
          INSERT INTO cache_entries (scope, key, value_json, updated_at)
          VALUES ('retained', 'history', '"untouched"', 1);
        `);
        database.enableDefensive?.(false);
        database.exec("PRAGMA writable_schema = ON");
        database
          .prepare("UPDATE sqlite_schema SET sql = ? WHERE name = 'idx_agent_cache_updated'")
          .run(
            "CREATE INDEX idx_agent_cache_updated ON cache_entries(scope, updated_at DESC, key)",
          );
        database.exec("PRAGMA writable_schema = OFF");
      }
      fs.chmodSync(pathname, 0o600);
      const worker = vi.spyOn(integrityWorker, "assertSqliteIntegrityInWorker");
      const migration = {
        kind: "agent" as const,
        agentId: "main",
        path: pathname,
        foundVersion: version,
        supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      };
      try {
        const result = withMaintenance(async () => {
          const preparedDiscovery = prepareAgentDatabaseMigrationDiscovery({
            env: state.env,
            configuredAgentDatabaseTargets: [{ agentId: "main", path: pathname }],
          });
          const prepared = await prepareDoctorDatabaseMigrations({
            ...migrationParams(state.env, [migration]),
            check,
          });
          expect(prepared.warnings).toEqual([]);
          preparedDiscovery.versionMigrations = prepared.versionMigrations;
          return migrateLegacyMediaPersistence({
            env: state.env,
            preparedDiscovery,
            integrityCheck: check,
          });
        });
        if (check === "full") {
          await expect(result).rejects.toThrow(/integrity_check.*idx_agent_cache_updated/su);
        } else {
          await expect(result).resolves.toMatchObject({ warnings: [] });
          if (version === 24) {
            // The byte-equal capture already checked this unchanged source.
            expect(worker.mock.calls.filter((call) => call[0] === pathname)).toHaveLength(0);
          }
        }
      } finally {
        worker.mockRestore();
      }
      using database = new DatabaseSync(pathname, { readOnly: true });
      expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(
        check === "full" ? version : OPENCLAW_AGENT_SCHEMA_VERSION,
      );
      expect(database.prepare("SELECT value_json FROM cache_entries").get()?.value_json).toBe(
        '"untouched"',
      );
    });
  },
);

it.each([
  { check: "quick", update: false },
  { check: "full", update: false },
  { check: "quick", update: true },
  { check: "full", update: true },
] as const)(
  "carries only full upgrade verification into runtime admission ($check, update=$update)",
  async ({ check, update }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      if (update) {
        state.env.OPENCLAW_UPDATE_IN_PROGRESS = "1";
      }
      const cfg: OpenClawConfig = {
        agents: {
          entries: { main: {} },
          defaults: { systemAgent: { agentId: "main" } },
        },
        plugins: { enabled: false },
      };
      await state.writeConfig(cfg);
      openOpenClawStateDatabase({ env: state.env });
      const pathname = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
      const target = { agentId: "main", path: pathname };
      {
        using database = openLegacyDatabase(pathname);
        database.exec(`
          INSERT INTO cache_entries (scope, key, value_json, updated_at)
          VALUES ('retained', 'history', '"preserved"', 1);
        `);
      }
      let localFullChecks = 0;
      const open = sqlite.openNodeSqliteDatabase;
      vi.spyOn(sqlite, "openNodeSqliteDatabase").mockImplementation((...args) => {
        const database = open(...args);
        if (args[0] === pathname) {
          const prepare = database.prepare.bind(database);
          vi.spyOn(database, "prepare").mockImplementation((sql) => {
            if (/^PRAGMA integrity_check;?$/.test(sql)) {
              localFullChecks += 1;
            }
            return prepare(sql);
          });
        }
        return database;
      });
      const worker = vi.spyOn(integrityWorker, "assertSqliteIntegrityInWorker");
      const syncWorker = vi.spyOn(integrityWorker, "runSqliteIntegrityCheckInWorkerSync");
      const additiveSchema = vi.spyOn(agentSchema, "ensureOpenClawAgentSchema");
      const liveFullChecks = () =>
        localFullChecks +
        worker.mock.calls.filter((call) => call[0] === pathname && call[5]?.check !== "quick")
          .length +
        syncWorker.mock.calls.filter(
          ([call]) => call.databaseLabel === pathname && call.check !== "quick",
        ).length;
      try {
        await withMaintenance(async () => {
          const preparedDiscovery = prepareAgentDatabaseMigrationDiscovery({
            env: state.env,
            configuredAgentDatabaseTargets: [target],
          });
          const result = await prepareDoctorDatabaseMigrations({
            ...migrationParams(state.env, [
              {
                kind: "agent",
                ...target,
                foundVersion: 26,
                supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
              },
            ]),
            check,
            agentDatabaseTargets: [{ ...target, realPath: pathname, source: "configured" }],
          });
          expect(result.warnings).toEqual([]);
          preparedDiscovery.versionMigrations = result.versionMigrations;
          additiveSchema.mockClear();
          expect(
            await migrateLegacyMediaPersistence({
              env: state.env,
              preparedDiscovery,
              integrityCheck: update ? undefined : check,
            }),
          ).toMatchObject({ warnings: [] });
          expect(additiveSchema).toHaveBeenCalledTimes(update ? 0 : 1);
          const verification = readSqliteDatabaseIntegrityVerification(pathname);
          const validation = getOpenClawAgentDatabaseValidationForTransfer(target);
          // Updater backups verify private images; its inline migration checks the live source.
          const verifiedLiveSource = check === "full" && !update;
          if (verifiedLiveSource) {
            expect(verification).toBeDefined();
            expect(validation?.integrityVerifiedAt).toBe(verification?.verifiedAt);
          } else {
            expect(verification).toBeUndefined();
            expect(validation).toBeUndefined();
          }
          expect(liveFullChecks()).toBe(verifiedLiveSource ? 1 : 0);
          await expect(assertDoctorMaintenanceReady(cfg, state.env, () => {})).resolves.toEqual({
            schemaPublicationDeferred: false,
          });
          const reopened = openOpenClawAgentDatabase({ ...target, env: state.env });
          expect(
            reopened.db
              .prepare("SELECT value_json FROM cache_entries WHERE scope = 'retained'")
              .get(),
          ).toEqual({ value_json: '"preserved"' });
          expect(liveFullChecks()).toBe(verifiedLiveSource ? 1 : 0);
          expect(readSqliteDatabaseIntegrityVerification(pathname)).toEqual(verification);
        });
      } finally {
        vi.restoreAllMocks();
      }
    });
  },
);

it("excludes an older database that is both pending and indeterminate from version receipts", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    openOpenClawStateDatabase({ env: state.env });
    const targets = ["indeterminate"].map((agentId) => ({
      agentId,
      path: state.statePath("agents", agentId, "agent", "openclaw-agent.sqlite"),
    }));
    for (const target of targets) {
      openLegacyDatabase(target.path, 26, target.agentId).close();
    }
    const preflight = await preflightOpenClawDatabaseSchemas({
      env: state.env,
      configuredAgentDatabaseTargets: targets,
      verifyCurrentSchemaShape: true,
    });
    expect(preflight.pendingMigrations).toEqual([
      expect.objectContaining({ path: targets[0]!.path, foundVersion: 26 }),
    ]);
    expect(preflight.indeterminate).toEqual([
      expect.objectContaining({ kind: "agent", path: targets[0]!.path }),
    ]);
    const admitted = targets.filter(
      (target) => !preflight.indeterminate.some((failure) => failure.path === target.path),
    );
    const result = await withMaintenance(() =>
      prepareDoctorDatabaseMigrations({
        env: state.env,
        pendingDatabasePaths: preflight.pendingMigrations!.map((entry) => entry.path),
        pendingMigrations: preflight.pendingMigrations,
        databasePaths: admitted.map((target) => target.path),
        agentDatabaseTargets: admitted.map((target) => ({
          agentId: target.agentId,
          path: target.path,
          realPath: target.path,
          source: "configured" as const,
        })),
      }),
    );
    expect(result.versionMigrations).toEqual([]);
    for (const target of targets) {
      using database = new DatabaseSync(target.path, { readOnly: true });
      expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(26);
    }
  });
});

it("bounds the version phase and restores a committed member when a later migration fails", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const pathname = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
    using database = openLegacyDatabase(pathname);
    // Before optional pending-input first use, every present migration table
    // supports scoped recovery; present AUTOINCREMENT storage needs a full image.
    expect(database.prepare("SELECT * FROM session_pending_inputs").all()).toEqual([]);
    database.exec(`
      DROP TABLE session_pending_inputs;
      INSERT INTO context_engine_turn_outbox
        (rowid, advancement_key, engine_id, session_id, payload_json, created_at)
      VALUES (40, 'z-first', 'test', 'history', '{"state":"ready"}', 1),
             (91, 'a-second', 'test', 'history', '{"state":"blocked"}', 2);
      INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
      VALUES ('agent:main:main', 'history', '{"sessionId":"history","updatedAt":1}', 1);
      INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
      VALUES ('history', 'agent:main:main', 1, 1);
      INSERT INTO transcript_events (session_id, seq, event_json, created_at)
      VALUES ('history', 1, '{"type":"message","message":{"role":"user","content":"synthetic retained history"}}', 1);
      INSERT INTO cache_entries (scope, key, value_json, updated_at)
      VALUES ('migration-proof', 'unrelated', '"before"', 1);
      ANALYZE;
    `);
    // Older writers may lack startup additions. The version phase must leave
    // those siblings alone; subsequent same-version admission still repairs them.
    const column = database
      .prepare("PRAGMA table_info(session_nodes)")
      .all()
      .find((entry) => entry.name === "project_id");
    if (column) {
      database.exec("ALTER TABLE session_nodes DROP COLUMN project_id");
    }
    const migration = {
      kind: "agent" as const,
      agentId: "main",
      path: pathname,
      foundVersion: 26,
      supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
    };
    const failedMigration = {
      ...migration,
      agentId: "broken",
      path: state.statePath("agents", "broken", "agent", "openclaw-agent.sqlite"),
    };
    {
      using broken = openLegacyDatabase(failedMigration.path, 26, "broken");
      expect(broken.prepare("SELECT * FROM session_pending_inputs").all()).toEqual([]);
      broken.exec("DROP TABLE session_pending_inputs");
    }
    using failure = failVersionRunner(failedMigration.path);
    const migrations = [migration, failedMigration];
    const tables = resolveSchemaMigrationBackupTables(migration)!;
    const originalOutbox = database
      .prepare("SELECT rowid AS enqueue_sequence, * FROM context_engine_turn_outbox ORDER BY rowid")
      .all();
    const outboxSchemaQuery = `SELECT type, name, sql FROM sqlite_schema
      WHERE tbl_name = 'context_engine_turn_outbox' ORDER BY type, name`;
    const originalOutboxSchema = database.prepare(outboxSchemaQuery).all();
    await withMaintenance(async () => {
      await assertSqliteMigrationScopePreserved(database, tables, async () => {
        await expect(
          prepareDoctorDatabaseMigrations(migrationParams(state.env, migrations)),
        ).rejects.toThrow(/synthetic version runner failure/);
      });
    });
    expect(failure).toHaveBeenCalledTimes(migrations.length);
    database.close();
    {
      using restoredMain = new DatabaseSync(pathname, { readOnly: true });
      expect(restoredMain.prepare("PRAGMA user_version").get()?.user_version).toBe(26);
      expect(
        restoredMain
          .prepare("SELECT name FROM sqlite_schema WHERE name = 'session_pending_inputs'")
          .all(),
      ).toEqual([]);
      expect(
        restoredMain
          .prepare(
            "SELECT rowid AS enqueue_sequence, * FROM context_engine_turn_outbox ORDER BY rowid",
          )
          .all(),
      ).toEqual(originalOutbox);
    }
    {
      using broken = new DatabaseSync(failedMigration.path, { readOnly: true });
      expect(broken.prepare("PRAGMA user_version").get()?.user_version).toBe(26);
    }
    const archive = fs
      .readdirSync(path.dirname(pathname))
      .find((name) => name.endsWith(".scoped.bak"));
    expect(archive).toBeDefined();
    const backupPath = path.join(path.dirname(pathname), archive!);
    expect(inspectScopedMigrationSnapshot(backupPath).tables.map((table) => table.name)).toEqual(
      tables,
    );

    // Explicit recovery of the failed group must preserve subsequent writes by
    // unrelated owners while restoring the first member's original outbox.
    {
      using writer = new DatabaseSync(pathname);
      writer.exec(`UPDATE cache_entries SET value_json = '"later owner write"'
        WHERE scope = 'migration-proof'`);
    }
    await restoreDoctorMigrationBackup({ sourcePath: pathname, backupPath, env: state.env });
    {
      // Node 24.19 retains stale SELECT * metadata across another handle's table rebuild.
      using restored = new DatabaseSync(pathname, { readOnly: true });
      expect(restored.prepare("PRAGMA user_version").get()?.user_version).toBe(26);
      expect(restored.prepare(outboxSchemaQuery).all()).toEqual(originalOutboxSchema);
      expect(
        restored
          .prepare(
            "SELECT rowid AS enqueue_sequence, * FROM context_engine_turn_outbox ORDER BY rowid",
          )
          .all(),
      ).toEqual(originalOutbox);
      expect(
        restored
          .prepare("SELECT value_json FROM cache_entries WHERE scope = 'migration-proof'")
          .get()?.value_json,
      ).toBe('"later owner write"');
    }

    using reopened = new DatabaseSync(pathname);
    await withAgentDatabaseMaintenanceLease({ env: state.env }, async () => {
      agentSchema.ensureOpenClawAgentDatabaseSchema(reopened, {
        agentId: "main",
        path: pathname,
        env: state.env,
      });
      // Re-running at the same version retains the explicit repair contract.
      reopened.exec("ALTER TABLE session_nodes DROP COLUMN project_id");
      agentSchema.ensureOpenClawAgentDatabaseSchema(reopened, {
        agentId: "main",
        path: pathname,
        env: state.env,
      });
    });
    expect(reopened.prepare("PRAGMA table_info(session_nodes)").all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "project_id" })]),
    );
  });
});

it("preserves orphan history before admitting a group of scoped version migrations", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    openOpenClawStateDatabase({ env: state.env });
    const migrations = ["healthy", "main"].map((agentId) => ({
      kind: "agent" as const,
      agentId,
      path: state.statePath("agents", agentId, "agent", "openclaw-agent.sqlite"),
      foundVersion: 26,
      supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
    }));
    for (const migration of migrations) {
      using database = openLegacyDatabase(migration.path, 26, migration.agentId);
      // Exercise current-target scoped migrations before optional pending-input
      // first use, without discarding any accepted input or seeded history.
      expect(database.prepare("SELECT * FROM session_pending_inputs").all()).toEqual([]);
      database.exec("DROP TABLE session_pending_inputs");
      database.exec("PRAGMA foreign_keys = OFF;");
      database.exec(`
        INSERT INTO context_engine_turn_outbox
          (advancement_key, engine_id, session_id, payload_json, created_at)
        VALUES ('pending', 'test', 'retained', '{"state":"ready"}', 1);
        INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
        VALUES ('retained', 'retained', '{"sessionId":"retained","updatedAt":1}', 1),
               ('orphan', 'orphan', '{"sessionId":"orphan","updatedAt":1}', 1);
        INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
        VALUES ('retained', 'retained', 1, 1), ('orphan', 'orphan', 1, 1);
        INSERT INTO transcript_events (session_id, seq, event_json, created_at)
        VALUES ('retained', 1, '{"type":"message","message":{"role":"user","content":"keep"}}', 1),
               ('orphan', 1, '{"type":"message","message":{"role":"user","content":"preserve in recovery"}}', 1);
      `);
      if (migration.agentId === "main") {
        database.exec("DELETE FROM session_nodes WHERE session_key = 'orphan'");
      }
    }
    const damagedPath = migrations[1]!.path;
    const readHistory = (database: DatabaseSync) => ({
      windows: database.prepare("SELECT * FROM session_windows ORDER BY session_id").all(),
      events: database.prepare("SELECT * FROM transcript_events ORDER BY session_id, seq").all(),
    });
    let original: ReturnType<typeof readHistory>;
    {
      using database = new DatabaseSync(damagedPath, { readOnly: true });
      original = readHistory(database);
      expect(database.prepare("PRAGMA foreign_key_check").all()).toHaveLength(1);
    }
    await withMaintenance(async () => {
      const result = await prepareDoctorDatabaseMigrations(migrationParams(state.env, migrations));
      expect(result.warnings).toEqual([]);
      expect(result.changes).toContain(
        `Removed 1 orphan session window(s) from ${damagedPath}; their dependent history remains in the backup.`,
      );
    });
    for (const migration of migrations) {
      using database = new DatabaseSync(migration.path, { readOnly: true });
      expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(
        OPENCLAW_AGENT_SCHEMA_VERSION,
      );
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(
        database
          .prepare("SELECT name FROM sqlite_schema WHERE name = 'session_pending_inputs'")
          .all(),
      ).toEqual([]);
      expect(fs.readdirSync(path.dirname(migration.path))).toEqual(
        expect.arrayContaining([expect.stringMatching(/\.scoped\.bak$/)]),
      );
    }
    {
      using database = new DatabaseSync(damagedPath, { readOnly: true });
      const retained = readHistory(database);
      expect(retained.windows).toEqual(
        original.windows.filter((row) => row.session_id === "retained"),
      );
      expect(retained.events).toEqual(
        original.events.filter((row) => row.session_id === "retained"),
      );
    }
    const backups = fs
      .readdirSync(path.dirname(damagedPath))
      .filter((name) => name.startsWith("openclaw-session-window-recovery-"));
    expect(backups).toHaveLength(1);
    using backup = new DatabaseSync(
      path.join(path.dirname(damagedPath), backups[0]!, "database.sqlite"),
      { readOnly: true },
    );
    expect(backup.prepare("PRAGMA user_version").get()?.user_version).toBe(26);
    expect(readHistory(backup)).toEqual(original);
  });
});

it.each([
  { versionPhase: true, drift: false },
  { versionPhase: false, drift: false },
  { versionPhase: false, drift: true },
])(
  "prepares shared state before agent writes (versionPhase=$versionPhase, drift=$drift)",
  async ({ versionPhase, drift }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const shared = openOpenClawStateDatabase({ env: state.env });
      ensureGitHubPublicationSchema(shared.db);
      const sharedPath = shared.path;
      await closeOpenClawStateDatabaseAsync();
      {
        using database = new DatabaseSync(sharedPath);
        database.exec("ALTER TABLE github_publication_requests DROP COLUMN draft");
        if (versionPhase) {
          // The v34 source predates Template names; workspace CAS tables stay absent.
          restorePreTemplateStateIdentifiersForTest(database);
          database.exec(
            "PRAGMA user_version = 34; UPDATE schema_meta SET schema_version = 34 WHERE meta_key = 'primary'",
          );
        }
        if (drift) {
          database.exec(
            "ALTER TABLE github_publication_requests RENAME COLUMN branch TO unknown_branch",
          );
        }
      }
      const pathname = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
      fs.mkdirSync(path.dirname(pathname), { recursive: true });
      const agentVersion = versionPhase ? 26 : OPENCLAW_AGENT_SCHEMA_VERSION;
      {
        using database = new DatabaseSync(pathname);
        database.exec(getOpenClawAgentMigrationSchema(agentVersion));
        database.exec("PRAGMA user_version = " + agentVersion);
        database
          .prepare(
            "INSERT INTO schema_meta(meta_key,role,schema_version,agent_id,created_at,updated_at) VALUES ('primary','agent',?,'main',1,1)",
          )
          .run(agentVersion);
        database.exec("ALTER TABLE session_nodes DROP COLUMN project_id");
      }
      const originalAgent = fs.readFileSync(pathname);
      const generations = readUpdateDatabaseGenerations([sharedPath, pathname]);
      const capture = versionPhase
        ? undefined
        : createUpdateDoctorDatabaseWriteCapture(generations, {
            env: state.env,
            signal: new AbortController().signal,
            warn: () => {},
          });
      await withMaintenance(async () => {
        await capture?.admit();
        const prepare = () =>
          prepareDoctorDatabaseMigrations({
            env: state.env,
            pendingDatabasePaths: versionPhase ? [sharedPath, pathname] : [],
            pendingMigrations: versionPhase
              ? [
                  {
                    kind: "state",
                    path: sharedPath,
                    foundVersion: 34,
                    supportedVersion: OPENCLAW_STATE_SCHEMA_VERSION,
                  },
                  {
                    kind: "agent",
                    path: pathname,
                    foundVersion: 26,
                    supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
                  },
                ]
              : [],
            databasePaths: [pathname],
            agentDatabaseTargets: [
              { agentId: "main", path: pathname, realPath: pathname, source: "disk" },
            ],
          });
        const preparation = capture ? capture.run(prepare) : prepare();
        if (drift) {
          await expect(preparation).rejects.toThrow(/github_publication_requests|unknown_branch/);
        } else {
          expect((await preparation).warnings).toEqual([]);
        }
        await capture?.settle();
      });
      if (drift) {
        expect(fs.readFileSync(pathname)).toEqual(originalAgent);
      } else {
        using agent = new DatabaseSync(pathname, { readOnly: true });
        expect(agent.prepare("PRAGMA user_version").get()?.user_version).toBe(
          OPENCLAW_AGENT_SCHEMA_VERSION,
        );
        if (!versionPhase) {
          expect(agent.prepare("SELECT project_id FROM session_nodes").all()).toEqual([]);
        }
        using database = new DatabaseSync(sharedPath, { readOnly: true });
        expect(database.prepare("SELECT draft FROM github_publication_requests").all()).toEqual([]);
        if (capture) {
          expect(capture.receipt).toMatchObject({ unchanged: true, fromGenerations: generations });
        }
      }
    });
  },
);

it("keeps an existing cached shared-state handle open and usable when Doctor has no pair to commit", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cached = openOpenClawStateDatabase({ env: state.env });
    try {
      expect(cached.db.isOpen).toBe(true);
      await withMaintenance(async () => {
        await prepareDoctorDatabaseMigrations({
          env: state.env,
          pendingDatabasePaths: [],
          databasePaths: [cached.path],
          agentDatabaseTargets: [],
        });
      });
      // With no pair captured (pairRollback === undefined), Doctor must NOT globally close
      // unrelated cached/retained shared-state handles.
      expect(cached.db.isOpen).toBe(true);
      expect(cached.db.prepare("SELECT 1 AS ok").get()).toEqual({ ok: 1 });
    } finally {
      await closeOpenClawStateDatabaseAsync();
    }
  });
});

it("holds an ambiguous pre-seal paired commit by default, requires explicit confirmation and exclusive state-dir lock, restores once via attended Doctor entry, and is an idempotent no-op on repeat (1d/R34-1/R34-2)", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const {
      captureNonTrialPairRollback,
      hasPendingNonTrialPairRollback,
      inspectPendingNonTrialPairRollbackHold,
    } = await import("../state/state-upgrade-pair-rollback.js");
    const { acquireGatewayLock } = await import("../infra/gateway-lock.js");
    const dbA = state.statePath("state", "openclaw.sqlite");
    const dbB = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
    fs.mkdirSync(path.dirname(dbA), { recursive: true });
    fs.mkdirSync(path.dirname(dbB), { recursive: true });
    for (const [file, label] of [
      [dbA, "before-a"],
      [dbB, "before-b"],
    ] as const) {
      using db = new DatabaseSync(file);
      db.exec("CREATE TABLE marker(label TEXT)");
      db.prepare("INSERT INTO marker(label) VALUES (?)").run(label);
    }

    const rollback = await captureNonTrialPairRollback(state.stateDir, [
      { path: dbA, engine: "sqlite" },
      { path: dbB, engine: "sqlite" },
    ]);
    expect(rollback).toBeDefined();
    {
      using a = new DatabaseSync(dbA);
      a.exec("UPDATE marker SET label = 'after-a'");
    }
    {
      using b = new DatabaseSync(dbB);
      b.exec("UPDATE marker SET label = 'after-b'");
    }
    // Simulate whole-process kill in the pre-seal window: `committing` present, `committed` absent.
    fs.writeFileSync(path.join(rollback!.backupDir, "committing"), `${rollback!.manifest.runId}\n`);

    // 0. Read-only diagnostic Doctor inspection MUST report HOLD naming the pair + attended command!
    const diagHold = inspectPendingNonTrialPairRollbackHold(state.stateDir);
    expect(diagHold).toMatch(/openclaw doctor --restore-ambiguous-pair-rollback --yes/i);
    expect(diagHold).toContain(dbA);
    expect(diagHold).toContain(dbB);
    expect(hasPendingNonTrialPairRollback(state.stateDir)).toBe(true);

    // 1. Default Doctor preparation MUST HOLD and name the attended recovery command!
    await expect(
      prepareDoctorDatabaseMigrations({
        env: state.env,
        pendingDatabasePaths: [],
        databasePaths: [dbA, dbB],
        agentDatabaseTargets: [],
      }),
    ).rejects.toThrow(/openclaw doctor --restore-ambiguous-pair-rollback --yes/i);
    expect(hasPendingNonTrialPairRollback(state.stateDir)).toBe(true);

    // 2. Attended entry WITHOUT confirmation MUST refuse!
    await expect(
      restoreAmbiguousPairRollbackForDoctor({ env: state.env, confirmed: false }),
    ).rejects.toThrow(/explicit confirmation/i);
    expect(hasPendingNonTrialPairRollback(state.stateDir)).toBe(true);

    // 2b. Attended entry while another Gateway/writer holds the exclusive state lock MUST refuse!
    const liveLock = await acquireGatewayLock({
      env: state.env,
      databaseAccess: "none",
      allowInTests: true,
    });
    expect(liveLock).toBeDefined();
    try {
      await expect(
        restoreAmbiguousPairRollbackForDoctor({ env: state.env, confirmed: true }),
      ).rejects.toThrow();
      expect(hasPendingNonTrialPairRollback(state.stateDir)).toBe(true);
    } finally {
      await liveLock?.release();
    }

    // 3. Attended entry WITH confirmation and exclusive custody restores BOTH predecessor rows ONCE
    //    AND preserves an unrelated cached shared-state handle outside `state.stateDir`!
    await withOpenClawTestState({ scenario: "minimal" }, async (unrelatedState) => {
      const unrelatedCached = openOpenClawStateDatabase({ env: unrelatedState.env });
      try {
        expect(unrelatedCached.db.isOpen).toBe(true);
        const first = await restoreAmbiguousPairRollbackForDoctor({
          env: state.env,
          confirmed: true,
        });
        expect(first.restored).toBe(true);
        expect(hasPendingNonTrialPairRollback(state.stateDir)).toBe(false);
        expect(inspectPendingNonTrialPairRollbackHold(state.stateDir)).toBeUndefined();
        expect(unrelatedCached.db.isOpen).toBe(true);
        expect(unrelatedCached.db.prepare("SELECT 1 AS ok").get()).toEqual({ ok: 1 });
      } finally {
        await closeOpenClawStateDatabaseAsync();
      }
    });
    {
      using a = new DatabaseSync(dbA, { readOnly: true });
      using b = new DatabaseSync(dbB, { readOnly: true });
      expect(a.prepare("SELECT label FROM marker").get()).toEqual({ label: "before-a" });
      expect(b.prepare("SELECT label FROM marker").get()).toEqual({ label: "before-b" });
    }

    // 4. Repeating the attended entry is an idempotent no-op AND leaves unrelated cached handles open!
    await withOpenClawTestState({ scenario: "minimal" }, async (unrelatedState) => {
      const cached = openOpenClawStateDatabase({ env: unrelatedState.env });
      try {
        expect(cached.db.isOpen).toBe(true);
        const repeat = await restoreAmbiguousPairRollbackForDoctor({
          env: state.env,
          confirmed: true,
        });
        expect(repeat.restored).toBe(false);
        expect(cached.db.isOpen).toBe(true);
        expect(cached.db.prepare("SELECT 1 AS ok").get()).toEqual({ ok: 1 });
      } finally {
        await closeOpenClawStateDatabaseAsync();
      }
    });

    // 5. A pre-commit capture (no `committing` marker) MUST be refused by the ambiguity flag!
    const preCommit = await captureNonTrialPairRollback(state.stateDir, [
      { path: dbA, engine: "sqlite" },
      { path: dbB, engine: "sqlite" },
    ]);
    expect(preCommit).toBeDefined();
    {
      using a = new DatabaseSync(dbA);
      a.exec("UPDATE marker SET label = 'pre-commit-newer-a'");
    }
    await expect(
      restoreAmbiguousPairRollbackForDoctor({ env: state.env, confirmed: true }),
    ).rejects.toThrow(/never entered commit/i);
    {
      using a = new DatabaseSync(dbA, { readOnly: true });
      expect(a.prepare("SELECT label FROM marker").get()).toEqual({ label: "pre-commit-newer-a" });
    }
  });
});
