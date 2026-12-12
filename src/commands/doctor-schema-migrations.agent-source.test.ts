import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { expectBytesEqual } from "../../test/helpers/file-snapshots.js";
import { bindFreshClientCredentialStore } from "../infra/client-credential-migration.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import * as agentSchema from "../state/openclaw-agent-db-schema.js";
import { getOpenClawAgentMigrationSchema } from "../state/openclaw-agent-schema-history.js";
import { withoutAgentToolUsage } from "../state/openclaw-agent-tool-usage-schema.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import { getOpenClawStatePredecessorSchema } from "../state/openclaw-state-schema-runtime.js";
import { upgradeStateOnGatewayStart } from "../state/state-upgrade-startup.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { cleanupSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import { resolvePrefix, writeTrial } from "../update/store.js";
import { prepareDoctorDatabaseMigrations } from "./doctor-schema-migrations.js";
import { withMaintenance } from "./doctor-schema-migrations.test-support.js";

type Stores = { stateDir: string; state: string; agents: Record<string, string> };
type AgentFixtureKind = "valid" | "unsupported" | "malformed-v43";

async function withPreUpgradeStores(
  agents: Record<string, AgentFixtureKind>,
  run: (stores: Stores, env: NodeJS.ProcessEnv) => Promise<void>,
) {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    await state.writeConfig({
      agents: { list: Object.keys(agents).map((id, index) => ({ id, default: index === 0 })) },
    });
    const stores: Stores = {
      stateDir: state.statePath(),
      state: state.statePath("state", "openclaw.sqlite"),
      agents: {},
    };
    fs.mkdirSync(path.dirname(stores.state), { recursive: true });
    {
      using database = new DatabaseSync(stores.state);
      database.exec(getOpenClawStatePredecessorSchema(39));
      database.exec(`PRAGMA journal_mode = WAL;
        PRAGMA user_version = 39;
        INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
          VALUES ('primary', 'global', 39, 1, 1);
        INSERT INTO config_machine_state VALUES ('state.schema.contentVersion', '39', 1);`);
      runSqliteImmediateTransactionSync(database, () =>
        bindFreshClientCredentialStore(database, { env: state.env, path: stores.state }),
      );
    }
    for (const [agentId, shape] of Object.entries(agents)) {
      const pathname = state.statePath("agents", agentId, "agent", "openclaw-agent.sqlite");
      fs.mkdirSync(path.dirname(pathname), { recursive: true });
      using database = new DatabaseSync(pathname);
      const schema = getOpenClawAgentMigrationSchema(42);
      database.exec(shape === "unsupported" ? withoutAgentToolUsage(schema) : schema);
      database.exec(`PRAGMA journal_mode = WAL;
        PRAGMA user_version = 42;
        INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
          VALUES ('primary', 'agent', 42, '${agentId}', 1, 1);
        INSERT OR IGNORE INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);
        INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
          VALUES ('agent:${agentId}:main', 'kept', '{"sessionId":"kept","updatedAt":1}', 1);
        UPDATE session_nodes SET entry_valid = 1;`);
      if (shape === "malformed-v43") {
        database.exec(`
          INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
            VALUES ('kept', 'agent:${agentId}:main', 1, 1);
          INSERT INTO session_pending_inputs (
            input_id, session_key, session_id, idempotency_key, run_id,
            request_hash, message_json, lifecycle_generation, state, accepted_at
          ) VALUES (
            'bad-input', 'agent:${agentId}:main', 'kept', 'idem-1', 'run-1',
            'hash-1', '{"broken', 'gen-1', 'cancelled', 1
          );
        `);
      }
      stores.agents[agentId] = pathname;
    }
    await run(stores, state.env);
  });
}

function versionMigrations(stores: Stores, env: NodeJS.ProcessEnv) {
  const agents = Object.entries(stores.agents);
  return {
    env,
    pendingDatabasePaths: [stores.state, ...agents.map(([, pathname]) => pathname)],
    pendingMigrations: [
      {
        kind: "state" as const,
        path: stores.state,
        foundVersion: 39,
        supportedVersion: OPENCLAW_STATE_SCHEMA_VERSION,
      },
      ...agents.map(([agentId, pathname]) => ({
        kind: "agent" as const,
        agentId,
        path: pathname,
        foundVersion: 42,
        supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      })),
    ],
    databasePaths: agents.map(([, pathname]) => pathname),
    agentDatabaseTargets: agents.map(([agentId, pathname]) => ({
      agentId,
      path: pathname,
      realPath: pathname,
      source: "disk" as const,
    })),
  };
}

function captureFamilies(stores: Stores) {
  return [stores.state, ...Object.values(stores.agents)].map((pathname) => ({
    pathname,
    entries: fs.readdirSync(path.dirname(pathname)).toSorted(),
    bytes: fs.readFileSync(pathname),
  }));
}

function readVersion(pathname: string) {
  using database = new DatabaseSync(pathname, { readOnly: true });
  return database.prepare("PRAGMA user_version").get()?.user_version;
}

async function expectFamiliesUnchanged(stores: Stores, before: ReturnType<typeof captureFamilies>) {
  await cleanupSessionStateForTest();
  expect(readVersion(stores.state)).toBe(39);
  for (const [index, family] of captureFamilies(stores).entries()) {
    expect(
      family.entries.filter((name) => !/-(wal|shm)$/.test(name)),
      family.pathname,
    ).toEqual(before[index]!.entries);
    expect(fs.statSync(`${family.pathname}-wal`, { throwIfNoEntry: false })?.size ?? 0).toBe(0);
    expectBytesEqual(family.bytes, before[index]!.bytes, family.pathname);
  }
  expect(fs.existsSync(path.join(stores.stateDir, "session-sqlite-migration-runs"))).toBe(false);
}

function readContent(pathname: string) {
  using database = new DatabaseSync(pathname, { readOnly: true });
  const schema = database
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_stat%' ORDER BY type, name",
    )
    .all();
  return {
    userVersion: database.prepare("PRAGMA user_version").get()?.user_version,
    schema,
    rows: schema
      .filter((entry) => entry.type === "table" && !String(entry.sql).startsWith("CREATE VIRTUAL"))
      .map(({ name }) => {
        const order = database
          .prepare(`SELECT * FROM "${String(name)}"`)
          .columns()
          .map((_, index) => index + 1)
          .join(", ");
        return database.prepare(`SELECT * FROM "${String(name)}" ORDER BY ${order}`).all();
      }),
  };
}

it("refuses an unsupported agent store before Doctor migrates either database", async () => {
  await withPreUpgradeStores({ main: "valid", broken: "unsupported" }, async (stores, env) => {
    const before = captureFamilies(stores);
    await withMaintenance(async () => {
      await expect(prepareDoctorDatabaseMigrations(versionMigrations(stores, env))).rejects.toThrow(
        /ambiguous schema 42 \(expected exactly one of agent_tool_usage or session_recipient_authority\)/,
      );
    });
    await expectFamiliesUnchanged(stores, before);
  });
});

it("refuses an unsupported agent store before gateway start migrates either database", async () => {
  await withPreUpgradeStores({ main: "valid", broken: "unsupported" }, async (stores, env) => {
    const before = captureFamilies(stores);
    await expect(upgradeStateOnGatewayStart(env, () => true)).rejects.toThrow(
      /ambiguous schema 42 \(expected exactly one of agent_tool_usage or session_recipient_authority\)/,
    );
    await expectFamiliesUnchanged(stores, before);
  });
});

it("records the pre-upgrade pair that restores state and agents after a real v43 agent step fails", async () => {
  await withPreUpgradeStores({ main: "valid", later: "malformed-v43" }, async (stores, env) => {
    const before = captureFamilies(stores);
    const content = before.map(({ pathname }) => readContent(pathname));
    await withMaintenance(async () => {
      await expect(prepareDoctorDatabaseMigrations(versionMigrations(stores, env))).rejects.toThrow(
        /malformed JSON/i,
      );
    });
    await cleanupSessionStateForTest();
    expect(readVersion(stores.state)).toBe(OPENCLAW_STATE_SCHEMA_VERSION);
    expect(readVersion(stores.agents.main!)).toBe(OPENCLAW_AGENT_SCHEMA_VERSION);
    expect(readVersion(stores.agents.later!)).toBe(42);

    const runs = path.join(stores.stateDir, "session-sqlite-migration-runs");
    const manifests = fs
      .readdirSync(runs)
      .map((name) => JSON.parse(fs.readFileSync(path.join(runs, name), "utf8")));
    expect(manifests).toHaveLength(1);
    expect(manifests[0].completedAt).toBeUndefined();
    const moves: { sqlitePath: string; archivePath: string }[] = manifests[0].targets.map(
      (target: { sqlitePath: string; completedMoves: { archivePath: string }[] }) => ({
        sqlitePath: target.sqlitePath,
        archivePath: target.completedMoves[0]!.archivePath,
      }),
    );
    expect(moves.map(({ sqlitePath }) => sqlitePath).toSorted()).toEqual(
      before.map(({ pathname }) => fs.realpathSync(pathname)).toSorted(),
    );
    for (const { sqlitePath, archivePath } of moves) {
      for (const suffix of ["-wal", "-shm", "-journal", ".seal"]) {
        fs.rmSync(`${sqlitePath}${suffix}`, { force: true });
      }
      fs.copyFileSync(archivePath, sqlitePath);
    }
    expect(before.map(({ pathname }) => readContent(pathname))).toEqual(content);
  });
});

it("automatically restores the pre-start pair on non-trial gateway start when a real v43 agent step fails", async () => {
  await withPreUpgradeStores({ main: "valid", later: "malformed-v43" }, async (stores, env) => {
    const before = captureFamilies(stores);
    const content = before.map(({ pathname }) => readContent(pathname));
    await expect(upgradeStateOnGatewayStart(env, () => true)).rejects.toThrow(/malformed JSON/i);
    await cleanupSessionStateForTest();
    expect(readVersion(stores.state)).toBe(39);
    expect(readVersion(stores.agents.main!)).toBe(42);
    expect(readVersion(stores.agents.later!)).toBe(42);
    for (const [index, family] of captureFamilies(stores).entries()) {
      expectBytesEqual(family.bytes, before[index]!.bytes, family.pathname);
    }
    expect(before.map(({ pathname }) => readContent(pathname))).toEqual(content);
    expect(fs.existsSync(path.join(stores.stateDir, ".upgrade-pair-rollback.json"))).toBe(false);
  });
});

it("refuses an unsupported agent in a launcher trial before checkpointing live WAL files", async () => {
  await withPreUpgradeStores({ main: "valid", broken: "unsupported" }, async (stores, env) => {
    const prefix = resolvePrefix(env);
    const targetDir = path.join(prefix, "releases", "next", "openclaw");
    fs.mkdirSync(targetDir, { recursive: true });
    await writeTrial(
      {
        v: 2,
        runId: "trial-precheck-order",
        phase: "trial",
        target: "releases/next/openclaw",
        previous: "releases/prev/openclaw",
        version: "9.9.9",
        createdAt: Date.now(),
        attempts: 1,
      },
      prefix,
    );
    const writeWal = `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(stores.state)});
      db.exec("PRAGMA wal_autocheckpoint = 0; INSERT INTO config_machine_state VALUES ('trial.wal.probe', '1', 1);");
      process.kill(process.pid, "SIGKILL");`;
    spawnSync(process.execPath, ["-e", writeWal]);
    const stateBefore = fs.readFileSync(stores.state);
    const walBefore = fs.readFileSync(`${stores.state}-wal`);
    expect(walBefore.length).toBeGreaterThan(0);

    await expect(upgradeStateOnGatewayStart(env, () => true)).rejects.toThrow(
      /ambiguous schema 42 \(expected exactly one of agent_tool_usage or session_recipient_authority\)/,
    );
    await cleanupSessionStateForTest();
    expectBytesEqual(fs.readFileSync(stores.state), stateBefore, stores.state);
    expectBytesEqual(fs.readFileSync(`${stores.state}-wal`), walBefore, `${stores.state}-wal`);
    expect(fs.existsSync(path.join(path.dirname(targetDir), ".restore"))).toBe(false);
  });
});

it("admits a supported v42 agent with a hot rollback journal through Doctor and refuses an invalid/mismatched journal", async () => {
  // Valid hot rollback journal on a supported v42 store: Doctor's journal-aware admission
  // must recover the prepared read-only copy instead of failing on a raw live read.
  await withPreUpgradeStores({ main: "valid" }, async (stores, env) => {
    const agentPath = stores.agents.main!;
    {
      using database = new DatabaseSync(agentPath);
      database.exec(`
        PRAGMA journal_mode = DELETE;
        INSERT INTO cache_entries (scope, key, value_json, updated_at)
          VALUES ('doctor-hot-journal', 'kept', '"committed-row"', 1);
      `);
    }
    const crash = `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(agentPath)});
      db.exec("PRAGMA cache_size = 1; BEGIN; UPDATE cache_entries SET value_json = json_quote(hex(randomblob(65536))) WHERE scope = 'doctor-hot-journal';");
      process.kill(process.pid, "SIGKILL");`;
    spawnSync(process.execPath, ["-e", crash]);
    expect(
      fs.statSync(`${agentPath}-journal`, { throwIfNoEntry: false })?.size ?? 0,
    ).toBeGreaterThan(0);

    await withMaintenance(async () => {
      await prepareDoctorDatabaseMigrations(versionMigrations(stores, env));
    });
    expect(readVersion(stores.state)).toBe(OPENCLAW_STATE_SCHEMA_VERSION);
    expect(readVersion(agentPath)).toBe(OPENCLAW_AGENT_SCHEMA_VERSION);
    using reader = new DatabaseSync(agentPath, { readOnly: true });
    expect(
      reader
        .prepare(
          "SELECT value_json FROM cache_entries WHERE scope = 'doctor-hot-journal' AND key = 'kept'",
        )
        .get(),
    ).toEqual({ value_json: '"committed-row"' });
  });

  // Invalid / mismatched hot rollback journal: must still refuse before either DB migrates.
  await withPreUpgradeStores({ main: "valid", broken: "unsupported" }, async (stores, env) => {
    const brokenPath = stores.agents.broken!;
    fs.writeFileSync(`${brokenPath}-journal`, Buffer.alloc(512, 0xff));
    const before = captureFamilies(stores);
    await withMaintenance(async () => {
      await expect(prepareDoctorDatabaseMigrations(versionMigrations(stores, env))).rejects.toThrow(
        /ambiguous schema 42|malformed|disk I\/O|corrupt/i,
      );
    });
    await expectFamiliesUnchanged(stores, before);
  });
});

it("admits a supported agent with a hot rollback journal and preserves committed data", async () => {
  await withPreUpgradeStores({ main: "valid" }, async (stores, env) => {
    const agentPath = stores.agents.main!;
    {
      using database = new DatabaseSync(agentPath);
      database.exec(`
        PRAGMA journal_mode = DELETE;
        INSERT INTO cache_entries (scope, key, value_json, updated_at)
          VALUES ('crash-proof', 'kept', '"committed-row"', 1);
      `);
    }
    const crash = `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(agentPath)});
      db.exec("PRAGMA cache_size = 1; BEGIN; UPDATE cache_entries SET value_json = json_quote(hex(randomblob(65536))) WHERE scope = 'crash-proof';");
      process.kill(process.pid, "SIGKILL");`;
    spawnSync(process.execPath, ["-e", crash]);
    expect(
      fs.statSync(`${agentPath}-journal`, { throwIfNoEntry: false })?.size ?? 0,
    ).toBeGreaterThan(0);

    const result = await upgradeStateOnGatewayStart(env, () => true);
    expect(result).toEqual({ status: "upgraded" });
    await cleanupSessionStateForTest();
    expect(readVersion(stores.state)).toBe(OPENCLAW_STATE_SCHEMA_VERSION);
    expect(readVersion(agentPath)).toBe(OPENCLAW_AGENT_SCHEMA_VERSION);
    using reader = new DatabaseSync(agentPath, { readOnly: true });
    expect(
      reader
        .prepare(
          "SELECT value_json FROM cache_entries WHERE scope = 'crash-proof' AND key = 'kept'",
        )
        .get(),
    ).toEqual({ value_json: '"committed-row"' });
  });
});

it("admits a supported agent with a live uncheckpointed WAL and preserves committed rows", async () => {
  await withPreUpgradeStores({ main: "valid" }, async (stores, env) => {
    const agentPath = stores.agents.main!;
    const crashWal = `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(agentPath)});
      db.exec("PRAGMA wal_autocheckpoint = 0; INSERT INTO cache_entries (scope, key, value_json, updated_at) VALUES ('wal-proof', 'kept', '\\"committed-wal-row\\"', 1);");
      process.kill(process.pid, "SIGKILL");`;
    spawnSync(process.execPath, ["-e", crashWal]);
    expect(fs.statSync(`${agentPath}-wal`, { throwIfNoEntry: false })?.size ?? 0).toBeGreaterThan(
      0,
    );

    const result = await upgradeStateOnGatewayStart(env, () => true);
    expect(result).toEqual({ status: "upgraded" });
    await cleanupSessionStateForTest();
    expect(readVersion(stores.state)).toBe(OPENCLAW_STATE_SCHEMA_VERSION);
    expect(readVersion(agentPath)).toBe(OPENCLAW_AGENT_SCHEMA_VERSION);
    using reader = new DatabaseSync(agentPath, { readOnly: true });
    expect(
      reader
        .prepare("SELECT value_json FROM cache_entries WHERE scope = 'wal-proof' AND key = 'kept'")
        .get(),
    ).toEqual({ value_json: '"committed-wal-row"' });
  });
});

it.each(["before-state", "after-state", "after-first-agent"] as const)(
  "restores an interrupted non-trial paired migration on the next gateway start (%s)",
  async (killPoint) => {
    await withPreUpgradeStores({ main: "valid", later: "malformed-v43" }, async (stores, env) => {
      const before = captureFamilies(stores);
      const content = before.map(({ pathname }) => readContent(pathname));
      const manifestPath = path.join(stores.stateDir, ".upgrade-pair-rollback.json");
      let capturedManifest: string | undefined;
      let capturedBackupDir: string | undefined;
      let capturedBackupCopy: string | undefined;
      const migrate = agentSchema.ensureOpenClawAgentDatabaseSchemaSteps;
      {
        using spy = vi
          .spyOn(agentSchema, "ensureOpenClawAgentDatabaseSchemaSteps")
          .mockImplementation((database, options) => {
            if (!capturedManifest && fs.existsSync(manifestPath)) {
              capturedManifest = fs.readFileSync(manifestPath, "utf8");
              const parsed = JSON.parse(capturedManifest) as { backupDir: string };
              capturedBackupDir = parsed.backupDir;
              capturedBackupCopy = `${parsed.backupDir}-snapshot`;
              fs.cpSync(parsed.backupDir, capturedBackupCopy, { recursive: true });
            }
            return migrate(database, options);
          });
        await expect(upgradeStateOnGatewayStart(env, () => true)).rejects.toThrow(
          /malformed JSON/i,
        );
        expect(spy).toHaveBeenCalled();
      }
      expect(capturedManifest).toBeDefined();
      fs.cpSync(capturedBackupCopy!, capturedBackupDir!, { recursive: true });
      fs.rmSync(capturedBackupCopy!, { recursive: true, force: true });
      fs.writeFileSync(manifestPath, capturedManifest!);
      if (killPoint === "after-state" || killPoint === "after-first-agent") {
        using stateDb = new DatabaseSync(stores.state);
        stateDb.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION};`);
      }
      if (killPoint === "after-first-agent") {
        using mainDb = new DatabaseSync(stores.agents.main!);
        mainDb.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION};`);
      }

      await expect(upgradeStateOnGatewayStart(env, () => true)).rejects.toThrow(/malformed JSON/i);
      await cleanupSessionStateForTest();
      expect(readVersion(stores.state)).toBe(39);
      expect(readVersion(stores.agents.main!)).toBe(42);
      expect(readVersion(stores.agents.later!)).toBe(42);
      expect(before.map(({ pathname }) => readContent(pathname))).toEqual(content);
      expect(fs.existsSync(manifestPath)).toBe(false);
    });
  },
);

it("keeps activation stopped and preserves the rollback manifest when a rollback image is corrupted", async () => {
  await withPreUpgradeStores({ main: "valid", later: "malformed-v43" }, async (stores, env) => {
    const manifestPath = path.join(stores.stateDir, ".upgrade-pair-rollback.json");
    const migrate = agentSchema.ensureOpenClawAgentDatabaseSchemaSteps;
    const failing = fs.realpathSync(stores.agents.later!);
    using spy = vi
      .spyOn(agentSchema, "ensureOpenClawAgentDatabaseSchemaSteps")
      .mockImplementation((database, options) => {
        if (database.location() === failing && fs.existsSync(manifestPath)) {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
            entries: { backup: string }[];
          };
          fs.writeFileSync(manifest.entries[0]!.backup, "corrupted-image");
        }
        return migrate(database, options);
      });
    await expect(upgradeStateOnGatewayStart(env, () => true)).rejects.toThrow(
      /automatic rollback also failed.*(size mismatch|checksum mismatch)/i,
    );
    expect(spy).toHaveBeenCalled();
    expect(fs.existsSync(manifestPath)).toBe(true);
  });
});
