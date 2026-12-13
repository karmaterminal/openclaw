import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { expectBytesEqual } from "../../test/helpers/file-snapshots.js";
import { bindFreshClientCredentialStore } from "../infra/client-credential-migration.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { assertOpenClawAgentCurrentRuntimeSchema } from "../state/openclaw-agent-db-schema-helpers.js";
import * as agentSchema from "../state/openclaw-agent-db-schema.js";
import * as outboxSequenceMigration from "../state/openclaw-agent-outbox-sequence-migration.js";
import { getOpenClawAgentMigrationSchema } from "../state/openclaw-agent-schema-history.js";
import { OPENCLAW_AGENT_SCHEMA_V26_SQL } from "../state/openclaw-agent-schema-v25.test-support.js";
import { withoutAgentToolUsage } from "../state/openclaw-agent-tool-usage-schema.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import { getOpenClawStatePredecessorSchema } from "../state/openclaw-state-schema-runtime.js";
import { captureNonTrialPairRollback } from "../state/state-upgrade-pair-rollback.js";
import { upgradeStateOnGatewayStart } from "../state/state-upgrade-startup.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { cleanupSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import { resolvePrefix, writeTrial } from "../update/store.js";
import { prepareDoctorDatabaseMigrations } from "./doctor-schema-migrations.js";
import { withMaintenance } from "./doctor-schema-migrations.test-support.js";

type Stores = { stateDir: string; state: string; agents: Record<string, string> };
type AgentFixtureKind =
  | "valid"
  | "unsupported"
  | "malformed-v43"
  | "fork-42"
  | "fork-42-no-goal-ops"
  | "fork-42-malformed-v43";

const FORK_V42_SCHEMA_SQL = fs.readFileSync(
  path.resolve(process.cwd(), "test/fixtures/sqlite/openclaw-agent-schema-fork-v42.sql"),
  "utf8",
);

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
      const isFork42 =
        shape === "fork-42" || shape === "fork-42-no-goal-ops" || shape === "fork-42-malformed-v43";
      const schema = isFork42 ? FORK_V42_SCHEMA_SQL : getOpenClawAgentMigrationSchema(42);
      database.exec(shape === "unsupported" ? withoutAgentToolUsage(schema) : schema);
      if (shape === "fork-42-no-goal-ops") {
        database.exec("DROP TABLE session_goal_operations;");
      }
      database.exec(`PRAGMA journal_mode = WAL;
        PRAGMA user_version = 42;
        INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
          VALUES ('primary', 'agent', 42, '${agentId}', 1, 1);
        INSERT OR IGNORE INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);
        INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
          VALUES ('agent:${agentId}:main', 'kept', '{"sessionId":"kept","updatedAt":1}', 1);
        UPDATE session_nodes SET entry_valid = 1;`);
      if (shape === "malformed-v43" || shape === "fork-42-malformed-v43") {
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

it("automatically restores the pre-start pair through Doctor when a real v43 agent step fails", async () => {
  await withPreUpgradeStores({ main: "valid", later: "malformed-v43" }, async (stores, env) => {
    const before = captureFamilies(stores);
    const content = before.map(({ pathname }) => readContent(pathname));
    await withMaintenance(async () => {
      await expect(prepareDoctorDatabaseMigrations(versionMigrations(stores, env))).rejects.toThrow(
        /malformed JSON/i,
      );
    });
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

it("automatically restores the pre-start pair including WAL-only committed rows on non-trial gateway start when a real v43 agent step fails", async () => {
  await withPreUpgradeStores({ main: "valid", later: "malformed-v43" }, async (stores, env) => {
    const writeWal = `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(stores.state)});
      db.exec("PRAGMA wal_autocheckpoint = 0; INSERT INTO config_machine_state VALUES ('r2.wal.only', 'kept-from-wal', 1);");
      process.kill(process.pid, "SIGKILL");`;
    spawnSync(process.execPath, ["-e", writeWal]);
    expect(
      fs.statSync(`${stores.state}-wal`, { throwIfNoEntry: false })?.size ?? 0,
    ).toBeGreaterThan(0);
    await expect(upgradeStateOnGatewayStart(env, () => true)).rejects.toThrow(/malformed JSON/i);
    await cleanupSessionStateForTest();
    expect(readVersion(stores.state)).toBe(39);
    expect(readVersion(stores.agents.main!)).toBe(42);
    expect(readVersion(stores.agents.later!)).toBe(42);
    using reader = new DatabaseSync(stores.state, { readOnly: true });
    expect(
      reader
        .prepare("SELECT value_json FROM config_machine_state WHERE state_key = 'r2.wal.only'")
        .get(),
    ).toEqual({ value_json: "kept-from-wal" });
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

it("keeps a WAL-mode main with absent companions untouched during scoped Doctor backup", async () => {
  await withPreUpgradeStores({ main: "fork-42" }, async (stores, env) => {
    const agentPath = stores.agents.main!;
    const agentDir = path.dirname(agentPath);
    for (const sidecar of [`${agentPath}-wal`, `${agentPath}-shm`, `${agentPath}-journal`]) {
      fs.rmSync(sidecar, { force: true });
    }
    const header = Buffer.alloc(20);
    const fd = fs.openSync(agentPath, "r");
    try {
      fs.readSync(fd, header, 0, 20, 0);
    } finally {
      fs.closeSync(fd);
    }
    expect(header[18]).toBe(2);
    expect(header[19]).toBe(2);
    expect(fs.readdirSync(agentDir).toSorted()).toEqual(["openclaw-agent.sqlite"]);
    const mainBefore = fs.readFileSync(agentPath);

    const { backupDoctorMigrationDatabases } = await import("./doctor-migration-backup.js");
    await withMaintenance(async () => {
      await backupDoctorMigrationDatabases({
        ...versionMigrations(stores, env),
        versionMigrationsOnly: true,
      });
    });

    const entriesAfter = fs.readdirSync(agentDir).toSorted();
    expect(entriesAfter.filter((name) => !name.includes(".pre-startup-migration-"))).toEqual([
      "openclaw-agent.sqlite",
    ]);
    expect(entriesAfter).not.toContain("openclaw-agent.sqlite-wal");
    expect(entriesAfter).not.toContain("openclaw-agent.sqlite-shm");
    expectBytesEqual(fs.readFileSync(agentPath), mainBefore, agentPath);
  });
});

it("keeps a WAL-mode main with empty -wal and present -shm byte-identical during scoped Doctor backup", async () => {
  await withPreUpgradeStores({ main: "fork-42" }, async (stores, env) => {
    const agentPath = stores.agents.main!;
    const walPath = `${agentPath}-wal`;
    const shmPath = `${agentPath}-shm`;
    fs.rmSync(`${agentPath}-journal`, { force: true });
    fs.writeFileSync(walPath, Buffer.alloc(0));
    fs.writeFileSync(shmPath, Buffer.alloc(32768, 0x5a));
    expect(fs.statSync(walPath).size).toBe(0);
    expect(fs.statSync(shmPath).size).toBe(32768);

    const sha256 = (filePath: string) =>
      createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
    const mainHashBefore = sha256(agentPath);
    const walHashBefore = sha256(walPath);
    const shmHashBefore = sha256(shmPath);

    const { backupDoctorMigrationDatabases } = await import("./doctor-migration-backup.js");
    await withMaintenance(async () => {
      await backupDoctorMigrationDatabases({
        ...versionMigrations(stores, env),
        versionMigrationsOnly: true,
      });
    });

    expect(sha256(agentPath)).toBe(mainHashBefore);
    expect(sha256(walPath)).toBe(walHashBefore);
    expect(sha256(shmPath)).toBe(shmHashBefore);
  });
});

it("admits a supported fork-42 agent with a hot rollback journal through Doctor and refuses an unrecoverable super-journal on an otherwise-admissible fork-42", async () => {
  const appendSuperJournalPointer = (journalPath: string, superJournalPath: string): void => {
    const name = Buffer.from(superJournalPath, "utf8");
    const trailer = Buffer.alloc(4 + name.length + 4 + 4 + 8);
    name.copy(trailer, 4);
    trailer.writeUInt32BE(name.length, 4 + name.length);
    let checksum = 0;
    for (const byte of name) {
      checksum = (checksum + byte) >>> 0;
    }
    trailer.writeUInt32BE(checksum, 8 + name.length);
    Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]).copy(trailer, 12 + name.length);
    fs.appendFileSync(journalPath, trailer);
  };

  // Positive control: valid hot rollback journal on a fleet fork-42 store migrates cleanly.
  await withPreUpgradeStores({ main: "fork-42" }, async (stores, env) => {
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

  // Negative control: an otherwise-admissible fleet fork-42 store whose ONLY defect is an
  // unrecoverable hot rollback journal (referencing a super-journal) must refuse before either
  // DB advances, leave the live family and journal bytes untouched, and succeed once that bad
  // journal is removed.
  await withPreUpgradeStores({ main: "fork-42" }, async (stores, env) => {
    const agentPath = stores.agents.main!;
    {
      using database = new DatabaseSync(agentPath);
      database.exec(`
        PRAGMA journal_mode = DELETE;
        INSERT INTO cache_entries (scope, key, value_json, updated_at)
          VALUES ('doctor-bad-journal', 'kept', '"committed-row"', 1);
      `);
    }
    const crash = `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(agentPath)});
      db.exec("PRAGMA cache_size = 1; BEGIN; UPDATE cache_entries SET value_json = json_quote(hex(randomblob(65536))) WHERE scope = 'doctor-bad-journal';");
      process.kill(process.pid, "SIGKILL");`;
    spawnSync(process.execPath, ["-e", crash]);
    const journalPath = `${agentPath}-journal`;
    const superJournalPath = path.join(path.dirname(agentPath), "openclaw-agent-mj000000900");
    fs.writeFileSync(superJournalPath, "super-journal");
    appendSuperJournalPointer(journalPath, superJournalPath);

    const before = captureFamilies(stores);
    const journalBefore = fs.readFileSync(journalPath);
    await withMaintenance(async () => {
      await expect(prepareDoctorDatabaseMigrations(versionMigrations(stores, env))).rejects.toThrow(
        /super-journal.*cannot be recovered privately/iu,
      );
    });
    await expectFamiliesUnchanged(stores, before);
    expectBytesEqual(fs.readFileSync(journalPath), journalBefore, journalPath);

    // Same DB without the unrecoverable journal is admitted and migrates cleanly.
    fs.rmSync(journalPath);
    fs.rmSync(superJournalPath);
    await withMaintenance(async () => {
      await prepareDoctorDatabaseMigrations(versionMigrations(stores, env));
    });
    expect(readVersion(stores.state)).toBe(OPENCLAW_STATE_SCHEMA_VERSION);
    expect(readVersion(agentPath)).toBe(OPENCLAW_AGENT_SCHEMA_VERSION);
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

it("admits and migrates a fork-42 agent store lacking session_goal_operations through both Doctor and gateway start", async () => {
  for (const owner of ["doctor", "gateway-start"] as const) {
    await withPreUpgradeStores({ main: "fork-42-no-goal-ops" }, async (stores, env) => {
      const agentPath = stores.agents.main!;
      {
        using beforeDb = new DatabaseSync(agentPath, { readOnly: true });
        expect(
          beforeDb
            .prepare(
              "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'session_goal_operations'",
            )
            .get(),
        ).toBeUndefined();
      }
      if (owner === "doctor") {
        await withMaintenance(async () => {
          await prepareDoctorDatabaseMigrations(versionMigrations(stores, env));
        });
      } else {
        const result = await upgradeStateOnGatewayStart(env, () => true);
        expect(result).toEqual({ status: "upgraded" });
        await cleanupSessionStateForTest();
      }
      expect(readVersion(stores.state)).toBe(OPENCLAW_STATE_SCHEMA_VERSION);
      expect(readVersion(agentPath)).toBe(OPENCLAW_AGENT_SCHEMA_VERSION);
      using afterDb = new DatabaseSync(agentPath, { readOnly: true });
      // Runtime schema admission must accept the migrated v49 store even though the
      // fork-42 source lacked session_goal_operations and ab688f05 removed its lazy ensurer.
      expect(() =>
        assertOpenClawAgentCurrentRuntimeSchema(afterDb, { agentId: "main", pathname: agentPath }),
      ).not.toThrow();
      expect(
        afterDb
          .prepare("SELECT current_session_id FROM session_nodes WHERE session_key = ?")
          .get("agent:main:main"),
      ).toEqual({ current_session_id: "kept" });
    });
  }
});

it("restores a fleet state-39 + fork-42 pair on late v43 failure and interrupted recovery through both Doctor and gateway start", async () => {
  for (const owner of ["doctor", "gateway-start"] as const) {
    await withPreUpgradeStores(
      { main: "fork-42", later: "fork-42-malformed-v43" },
      async (stores, env) => {
        const before = captureFamilies(stores);
        const preStartContent = before.map(({ pathname }) => readContent(pathname));
        const runOwner = async () => {
          if (owner === "doctor") {
            await withMaintenance(async () => {
              await prepareDoctorDatabaseMigrations(versionMigrations(stores, env));
            });
          } else {
            await upgradeStateOnGatewayStart(env, () => true);
          }
        };

        await expect(runOwner()).rejects.toThrow(/malformed JSON/i);
        await cleanupSessionStateForTest();
        expect(readVersion(stores.state)).toBe(39);
        expect(readVersion(stores.agents.main!)).toBe(42);
        expect(readVersion(stores.agents.later!)).toBe(42);
        expect(before.map(({ pathname }) => readContent(pathname))).toEqual(preStartContent);

        // Simulate an interrupted recovery: capture a real pending rollback pair, mutate
        // the live state DB as if a crash struck mid-upgrade, then re-run the same owner
        // to prove restartable restore back to the captured pre-start pair.
        await captureNonTrialPairRollback(
          stores.stateDir,
          before.map(({ pathname }) => ({ path: pathname, engine: "sqlite" as const })),
        );
        {
          using mutated = new DatabaseSync(stores.state);
          mutated.exec("PRAGMA user_version = 42;");
        }
        expect(readVersion(stores.state)).toBe(42);

        await expect(runOwner()).rejects.toThrow(/malformed JSON/i);
        await cleanupSessionStateForTest();
        expect(readVersion(stores.state)).toBe(39);
        expect(readVersion(stores.agents.main!)).toBe(42);
        expect(readVersion(stores.agents.later!)).toBe(42);
        expect(before.map(({ pathname }) => readContent(pathname))).toEqual(preStartContent);
      },
    );
  }
});

it("rediscovers pending migrations after direct Doctor recovery restores a crashed half-pair", async () => {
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
      await withMaintenance(async () => {
        await expect(
          prepareDoctorDatabaseMigrations(versionMigrations(stores, env)),
        ).rejects.toThrow(/malformed JSON/i);
      });
      expect(spy).toHaveBeenCalled();
    }
    expect(capturedManifest).toBeDefined();
    fs.cpSync(capturedBackupCopy!, capturedBackupDir!, { recursive: true });
    fs.rmSync(capturedBackupCopy!, { recursive: true, force: true });
    fs.writeFileSync(manifestPath, capturedManifest!);
    {
      using stateDb = new DatabaseSync(stores.state);
      stateDb.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION};`);
    }

    // Caller passes STALE pre-restore discovery that omits state (state was 42 before restore!).
    const full = versionMigrations(stores, env);
    const staleAgentsOnly = {
      ...full,
      pendingMigrations: full.pendingMigrations.filter((entry) => entry.kind === "agent"),
      pendingDatabasePaths: full.pendingMigrations
        .filter((entry) => entry.kind === "agent")
        .map((entry) => entry.path),
    };
    await withMaintenance(async () => {
      await expect(prepareDoctorDatabaseMigrations(staleAgentsOnly)).rejects.toThrow(
        /malformed JSON/i,
      );
    });
    await cleanupSessionStateForTest();
    expect(readVersion(stores.state)).toBe(39);
    expect(readVersion(stores.agents.main!)).toBe(42);
    expect(readVersion(stores.agents.later!)).toBe(42);
    expect(before.map(({ pathname }) => readContent(pathname))).toEqual(content);
    expect(fs.existsSync(manifestPath)).toBe(false);
  });
});

it("captures the untouched pre-start pair before Doctor's pre-backup session-window repair mutates live rows", async () => {
  await withPreUpgradeStores({ main: "valid", later: "malformed-v43" }, async (stores, env) => {
    // Seed an orphan session_windows row on main (FK off) so backupDoctorMigrationDatabases
    // triggers repairDoctorSessionWindowsBeforeMigration and deletes it if capture runs too late.
    {
      using mainDb = new DatabaseSync(stores.agents.main!);
      mainDb.exec(`
        PRAGMA foreign_keys = OFF;
        INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
          VALUES ('orphan-window', 'agent:main:missing-parent', 1, 1);
      `);
    }
    const before = captureFamilies(stores);
    await withMaintenance(async () => {
      await expect(prepareDoctorDatabaseMigrations(versionMigrations(stores, env))).rejects.toThrow(
        /malformed JSON/i,
      );
    });
    await cleanupSessionStateForTest();
    expect(readVersion(stores.state)).toBe(39);
    expect(readVersion(stores.agents.main!)).toBe(42);
    expect(readVersion(stores.agents.later!)).toBe(42);
    using mainReader = new DatabaseSync(stores.agents.main!, { readOnly: true });
    expect(
      mainReader
        .prepare("SELECT session_id FROM session_windows WHERE session_id = 'orphan-window'")
        .get(),
    ).toEqual({ session_id: "orphan-window" });
    expectBytesEqual(fs.readFileSync(stores.agents.main!), before[1]!.bytes, stores.agents.main!);
  });
});

it("fails closed on activation and fresh restart when commit directory fsync fails, preserving manifests and images for attended recovery", async () => {
  await withPreUpgradeStores({ main: "valid" }, async (stores, env) => {
    const before = captureFamilies(stores);
    const content = before.map(({ pathname }) => readContent(pathname));
    const manifestPath = path.join(stores.stateDir, ".upgrade-pair-rollback.json");
    const realFsync = fs.fsyncSync;
    let injected = false;
    {
      using spy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        if (!injected && fs.existsSync(manifestPath)) {
          const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { backupDir: string };
          if (
            fs.existsSync(path.join(parsed.backupDir, "committing")) &&
            !fs.existsSync(path.join(parsed.backupDir, "committed"))
          ) {
            injected = true;
            const err = new Error("EIO: completion dir fsync failed") as NodeJS.ErrnoException;
            err.code = "EIO";
            throw err;
          }
        }
        return realFsync(fd);
      });
      await expect(upgradeStateOnGatewayStart(env, () => true)).rejects.toThrow(
        /Ambiguous paired state upgrade commit/i,
      );
      expect(spy).toHaveBeenCalled();
    }
    expect(injected).toBe(true);
    await cleanupSessionStateForTest();
    // Manifests and backup images stay intact; activation stays stopped!
    expect(fs.existsSync(manifestPath)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      backupDir: string;
      entries: { backup: string }[];
    };
    expect(fs.existsSync(path.join(parsed.backupDir, "committing"))).toBe(true);
    expect(fs.existsSync(path.join(parsed.backupDir, "committed"))).toBe(false);
    for (const entry of parsed.entries) {
      expect(fs.existsSync(entry.backup)).toBe(true);
    }

    // Fresh Gateway restart MUST ALSO refuse (fail closed on on-disk ambiguity)!
    await expect(upgradeStateOnGatewayStart(env, () => true)).rejects.toThrow(
      /Ambiguous paired state upgrade commit/i,
    );
    // Fresh Doctor restart MUST ALSO refuse (fail closed on on-disk ambiguity)!
    await withMaintenance(async () => {
      await expect(prepareDoctorDatabaseMigrations(versionMigrations(stores, env))).rejects.toThrow(
        /Ambiguous paired state upgrade commit/i,
      );
    });

    // Attended recovery restores the exact pre-start pair and settles cleanly.
    const { restoreNonTrialPairRollback } = await import("../state/state-upgrade-pair-rollback.js");
    await expect(
      restoreNonTrialPairRollback(
        stores.stateDir,
        { info: () => {} },
        { allowAmbiguousCommit: true },
      ),
    ).resolves.toBe(true);
    await cleanupSessionStateForTest();
    expect(readVersion(stores.state)).toBe(39);
    expect(readVersion(stores.agents.main!)).toBe(42);
    expect(before.map(({ pathname }) => readContent(pathname))).toEqual(content);
    expect(fs.existsSync(manifestPath)).toBe(false);
  });
});

it("enforces the full post-restore preflight verdict and refuses an incompatible restored sibling", async () => {
  await withPreUpgradeStores({ main: "valid", later: "malformed-v43" }, async (stores, env) => {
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
      await withMaintenance(async () => {
        await expect(
          prepareDoctorDatabaseMigrations(versionMigrations(stores, env)),
        ).rejects.toThrow(/malformed JSON/i);
      });
      expect(spy).toHaveBeenCalled();
    }
    fs.cpSync(capturedBackupCopy!, capturedBackupDir!, { recursive: true });
    fs.rmSync(capturedBackupCopy!, { recursive: true, force: true });
    fs.writeFileSync(manifestPath, capturedManifest!);
    {
      using stateDb = new DatabaseSync(stores.state);
      stateDb.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION};`);
    }
    // Add an incompatible future-version sibling agent discovered only after restore.
    const futurePath = path.join(
      stores.stateDir,
      "agents",
      "future",
      "agent",
      "openclaw-agent.sqlite",
    );
    fs.mkdirSync(path.dirname(futurePath), { recursive: true });
    {
      using futureDb = new DatabaseSync(futurePath);
      futureDb.exec(getOpenClawAgentMigrationSchema(42));
      futureDb.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION + 1};`);
    }

    const full = versionMigrations(stores, env);
    const staleAgentsOnly = {
      ...full,
      pendingMigrations: full.pendingMigrations.filter((entry) => entry.kind === "agent"),
      pendingDatabasePaths: full.pendingMigrations
        .filter((entry) => entry.kind === "agent")
        .map((entry) => entry.path),
    };
    await withMaintenance(async () => {
      await expect(prepareDoctorDatabaseMigrations(staleAgentsOnly)).rejects.toThrow(
        /incompatible|newer than this build|refused/i,
      );
    });
    await cleanupSessionStateForTest();
    expect(readVersion(stores.state)).toBe(39);
  });
});

it("captures and restores an already-current agent target that Doctor's pre-backup repair can mutate", async () => {
  await withPreUpgradeStores({ main: "valid", later: "malformed-v43" }, async (stores, env) => {
    // Recreate main at the canonical current version BEFORE Doctor runs, then seed an orphan
    // session_windows row on it. main is NOT in pendingMigrations, but IS in agentDatabaseTargets!
    fs.rmSync(stores.agents.main!, { force: true });
    for (const suffix of ["-wal", "-shm", "-journal", ".seal"]) {
      fs.rmSync(`${stores.agents.main!}${suffix}`, { force: true });
    }
    {
      using mainDb = new DatabaseSync(stores.agents.main!);
      mainDb.exec(getOpenClawAgentMigrationSchema(OPENCLAW_AGENT_SCHEMA_VERSION));
      mainDb.exec(`PRAGMA journal_mode = WAL;
        PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION};
        INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
          VALUES ('primary', 'agent', ${OPENCLAW_AGENT_SCHEMA_VERSION}, 'main', 1, 1);
        INSERT OR IGNORE INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);
        INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
          VALUES ('agent:main:main', 'kept', '{"sessionId":"kept","updatedAt":1}', 1);
        UPDATE session_nodes SET entry_valid = 1;
        PRAGMA foreign_keys = OFF;
        INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
          VALUES ('current-orphan-window', 'agent:main:missing-parent', 1, 1);`);
    }
    const mainBefore = fs.readFileSync(stores.agents.main!);
    const full = versionMigrations(stores, env);
    const pendingWithoutCurrent = {
      ...full,
      pendingMigrations: full.pendingMigrations.filter(
        (entry) => entry.path !== stores.agents.main,
      ),
      pendingDatabasePaths: full.pendingDatabasePaths.filter((p) => p !== stores.agents.main),
    };
    await withMaintenance(async () => {
      await expect(prepareDoctorDatabaseMigrations(pendingWithoutCurrent)).rejects.toThrow(
        /malformed JSON/i,
      );
    });
    await cleanupSessionStateForTest();
    expect(readVersion(stores.state)).toBe(39);
    using mainReader = new DatabaseSync(stores.agents.main!, { readOnly: true });
    expect(
      mainReader
        .prepare(
          "SELECT session_id FROM session_windows WHERE session_id = 'current-orphan-window'",
        )
        .get(),
    ).toEqual({ session_id: "current-orphan-window" });
    expectBytesEqual(fs.readFileSync(stores.agents.main!), mainBefore, stores.agents.main!);
  });
});

it("captures and restores an already-current agent sibling even when shared state is already current", async () => {
  await withPreUpgradeStores({ main: "valid", later: "malformed-v43" }, async (stores, env) => {
    // Advance shared state to current version first, and recreate main at current version with an orphan window.
    await withMaintenance(async () => {
      const stateOnly = versionMigrations(stores, env);
      await prepareDoctorDatabaseMigrations({
        ...stateOnly,
        pendingMigrations: stateOnly.pendingMigrations.filter((e) => e.kind === "state"),
        pendingDatabasePaths: [stores.state],
        databasePaths: [],
        agentDatabaseTargets: [],
      });
    });
    await cleanupSessionStateForTest();
    expect(readVersion(stores.state)).toBe(OPENCLAW_STATE_SCHEMA_VERSION);

    fs.rmSync(stores.agents.main!, { force: true });
    for (const suffix of ["-wal", "-shm", "-journal", ".seal"]) {
      fs.rmSync(`${stores.agents.main!}${suffix}`, { force: true });
    }
    {
      using mainDb = new DatabaseSync(stores.agents.main!);
      mainDb.exec(getOpenClawAgentMigrationSchema(OPENCLAW_AGENT_SCHEMA_VERSION));
      mainDb.exec(`PRAGMA journal_mode = WAL;
        PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION};
        INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
          VALUES ('primary', 'agent', ${OPENCLAW_AGENT_SCHEMA_VERSION}, 'main', 1, 1);
        INSERT OR IGNORE INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);
        INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
          VALUES ('agent:main:main', 'kept', '{"sessionId":"kept","updatedAt":1}', 1);
        UPDATE session_nodes SET entry_valid = 1;
        PRAGMA foreign_keys = OFF;
        INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
          VALUES ('state-current-orphan', 'agent:main:missing-parent', 1, 1);`);
    }
    const mainBefore = fs.readFileSync(stores.agents.main!);
    const full = versionMigrations(stores, env);
    const agentOnlyPending = {
      ...full,
      pendingMigrations: full.pendingMigrations.filter((e) => e.path === stores.agents.later),
      pendingDatabasePaths: [stores.agents.later!],
    };
    await withMaintenance(async () => {
      await expect(prepareDoctorDatabaseMigrations(agentOnlyPending)).rejects.toThrow(
        /malformed JSON/i,
      );
    });
    await cleanupSessionStateForTest();
    using mainReader = new DatabaseSync(stores.agents.main!, { readOnly: true });
    expect(
      mainReader
        .prepare("SELECT session_id FROM session_windows WHERE session_id = 'state-current-orphan'")
        .get(),
    ).toEqual({ session_id: "state-current-orphan" });
    expectBytesEqual(fs.readFileSync(stores.agents.main!), mainBefore, stores.agents.main!);
  });
});

it("keeps pairRollback alive when deferPairRollbackCompletion is set for systemd full-backup fallback", async () => {
  await withPreUpgradeStores({ main: "valid" }, async (stores, env) => {
    const manifestPath = path.join(stores.stateDir, ".upgrade-pair-rollback.json");
    let deferred: Awaited<ReturnType<typeof prepareDoctorDatabaseMigrations>>["pairRollback"];
    await withMaintenance(async () => {
      const prepared = await prepareDoctorDatabaseMigrations({
        ...versionMigrations(stores, env),
        deferPairRollbackCompletion: true,
      });
      deferred = prepared.pairRollback;
      expect(deferred).toBeDefined();
      expect(fs.existsSync(manifestPath)).toBe(true);
    });
    expect(fs.existsSync(manifestPath)).toBe(true);
    // Simulate a fallback-phase crash/failure: the next start replays the deferred rollback cleanly.
    await expect(upgradeStateOnGatewayStart(env, () => true)).resolves.toEqual({
      status: "upgraded",
    });
    await cleanupSessionStateForTest();
    expect(fs.existsSync(manifestPath)).toBe(false);
  });
});

it("captures and restores even a scoped-only agent group before pre-backup orphan repair runs", async () => {
  await withPreUpgradeStores({ main: "valid" }, async (stores, env) => {
    // Advance shared state to current version so only scoped v26 agents are pending.
    await withMaintenance(async () => {
      const stateOnly = versionMigrations(stores, env);
      await prepareDoctorDatabaseMigrations({
        ...stateOnly,
        pendingMigrations: stateOnly.pendingMigrations.filter((e) => e.kind === "state"),
        pendingDatabasePaths: [stores.state],
        databasePaths: [],
        agentDatabaseTargets: [],
      });
    });
    await cleanupSessionStateForTest();

    const healthyPath = path.join(
      stores.stateDir,
      "agents",
      "healthy",
      "agent",
      "openclaw-agent.sqlite",
    );
    const brokenPath = path.join(
      stores.stateDir,
      "agents",
      "broken",
      "agent",
      "openclaw-agent.sqlite",
    );
    for (const [agentId, pathname] of [
      ["healthy", healthyPath],
      ["broken", brokenPath],
    ] as const) {
      fs.mkdirSync(path.dirname(pathname), { recursive: true });
      using db = new DatabaseSync(pathname);
      db.exec(OPENCLAW_AGENT_SCHEMA_V26_SQL);
      db.exec(`PRAGMA user_version = 26;
        INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
          VALUES ('primary', 'agent', 26, '${agentId}', 1, 1);
        DROP TABLE session_pending_inputs;`);
      if (agentId === "healthy") {
        db.exec(`PRAGMA foreign_keys = OFF;
          INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
            VALUES ('scoped-orphan', 'agent:healthy:missing', 1, 1);`);
      }
    }
    const healthyBefore = fs.readFileSync(healthyPath);
    const migrate = outboxSequenceMigration.migrateOutboxEnqueueSequenceInTransaction;
    const failing = fs.realpathSync(brokenPath);
    using failure = vi
      .spyOn(outboxSequenceMigration, "migrateOutboxEnqueueSequenceInTransaction")
      .mockImplementation((database) => {
        if (database.location() === failing) {
          throw new Error("synthetic scoped-group version failure");
        }
        return migrate(database);
      });

    await withMaintenance(async () => {
      await expect(
        prepareDoctorDatabaseMigrations({
          env,
          pendingDatabasePaths: [healthyPath, brokenPath],
          pendingMigrations: [
            {
              kind: "agent",
              path: healthyPath,
              foundVersion: 26,
              supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
            },
            {
              kind: "agent",
              path: brokenPath,
              foundVersion: 26,
              supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
            },
          ],
          databasePaths: [healthyPath, brokenPath],
          agentDatabaseTargets: [
            { agentId: "healthy", path: healthyPath, realPath: healthyPath, source: "disk" },
            { agentId: "broken", path: brokenPath, realPath: brokenPath, source: "disk" },
          ],
        }),
      ).rejects.toThrow(/synthetic scoped-group version failure/);
    });
    expect(failure).toHaveBeenCalled();
    await cleanupSessionStateForTest();
    expect(readVersion(healthyPath)).toBe(26);
    using reader = new DatabaseSync(healthyPath, { readOnly: true });
    expect(
      reader
        .prepare("SELECT session_id FROM session_windows WHERE session_id = 'scoped-orphan'")
        .get(),
    ).toEqual({ session_id: "scoped-orphan" });
    expectBytesEqual(fs.readFileSync(healthyPath), healthyBefore, healthyPath);
  });
});
