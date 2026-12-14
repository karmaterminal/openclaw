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
import * as outboxSequenceMigration from "../state/openclaw-agent-outbox-sequence-migration.js";
import { getOpenClawAgentMigrationSchema } from "../state/openclaw-agent-schema-history.js";
import { OPENCLAW_AGENT_SCHEMA_V26_SQL } from "../state/openclaw-agent-schema-v25.test-support.js";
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
        /missing table agent_tool_usage/,
      );
    });
    await expectFamiliesUnchanged(stores, before);
  });
});

it("refuses an unsupported agent store before gateway start migrates either database", async () => {
  await withPreUpgradeStores({ main: "valid", broken: "unsupported" }, async (stores, env) => {
    const before = captureFamilies(stores);
    await expect(upgradeStateOnGatewayStart(env, () => true)).rejects.toThrow(
      /missing table agent_tool_usage/,
    );
    await expectFamiliesUnchanged(stores, before);
  });
});

it("captures the pre-start pair and HOLDs through Doctor when a real v43 agent step fails", async () => {
  await withPreUpgradeStores({ main: "valid", later: "malformed-v43" }, async (stores, env) => {
    const before = captureFamilies(stores);
    const content = before.map(({ pathname }) => readContent(pathname));
    await withMaintenance(async () => {
      await expect(prepareDoctorDatabaseMigrations(versionMigrations(stores, env))).rejects.toThrow(
        /malformed JSON/i,
      );
    });
    await cleanupSessionStateForTest();
    // Ruled fallback: activation stays stopped with manifest + verified pre-start backup images preserved!
    const manifestPath = path.join(stores.stateDir, ".upgrade-pair-rollback.json");
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      entries: { live: string; backup: string }[];
    };
    const stateBackup = manifest.entries.find((e) => e.live === stores.state)!.backup;
    const mainBackup = manifest.entries.find((e) => e.live === stores.agents.main!)!.backup;
    const laterBackup = manifest.entries.find((e) => e.live === stores.agents.later!)!.backup;
    expect(readVersion(stateBackup)).toBe(39);
    expect(readVersion(mainBackup)).toBe(42);
    expect(readVersion(laterBackup)).toBe(42);
    for (const family of before) {
      const backup = manifest.entries.find((e) => e.live === family.pathname)!.backup;
      expectBytesEqual(fs.readFileSync(backup), family.bytes, backup);
    }
    expect(
      before.map(({ pathname }) =>
        readContent(manifest.entries.find((e) => e.live === pathname)!.backup),
      ),
    ).toEqual(content);
  });
});

it("captures the pre-start pair including WAL-only committed rows and HOLDs on non-trial gateway start when a real v43 agent step fails", async () => {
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
    // Ruled fallback: activation stays stopped in HOLD with verified pre-start backup images
    // (including the WAL-only committed row!) preserved for offline recovery.
    const manifestPath = path.join(stores.stateDir, ".upgrade-pair-rollback.json");
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      entries: { live: string; backup: string }[];
    };
    const stateBackup = manifest.entries.find((e) => e.live === stores.state)!.backup;
    const mainBackup = manifest.entries.find((e) => e.live === stores.agents.main!)!.backup;
    const laterBackup = manifest.entries.find((e) => e.live === stores.agents.later!)!.backup;
    expect(readVersion(stateBackup)).toBe(39);
    expect(readVersion(mainBackup)).toBe(42);
    expect(readVersion(laterBackup)).toBe(42);
    using reader = new DatabaseSync(stateBackup, { readOnly: true });
    expect(
      reader
        .prepare("SELECT value_json FROM config_machine_state WHERE state_key = 'r2.wal.only'")
        .get(),
    ).toEqual({ value_json: "kept-from-wal" });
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
      /missing table agent_tool_usage/,
    );
    await cleanupSessionStateForTest();
    expectBytesEqual(fs.readFileSync(stores.state), stateBefore, stores.state);
    expectBytesEqual(fs.readFileSync(`${stores.state}-wal`), walBefore, `${stores.state}-wal`);
    expect(fs.existsSync(path.join(path.dirname(targetDir), ".restore"))).toBe(false);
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
  "refuses with named HOLD on the next gateway start after an interrupted non-trial paired migration (%s)",
  async (killPoint) => {
    await withPreUpgradeStores({ main: "valid", later: "malformed-v43" }, async (stores, env) => {
      const before = captureFamilies(stores);
      const content = before.map(({ pathname }) => readContent(pathname));
      const manifestPath = path.join(stores.stateDir, ".upgrade-pair-rollback.json");
      await expect(upgradeStateOnGatewayStart(env, () => true)).rejects.toThrow(/malformed JSON/i);
      expect(fs.existsSync(manifestPath)).toBe(true);
      if (killPoint === "after-state" || killPoint === "after-first-agent") {
        using stateDb = new DatabaseSync(stores.state);
        stateDb.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION};`);
      }
      if (killPoint === "after-first-agent") {
        using mainDb = new DatabaseSync(stores.agents.main!);
        mainDb.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION};`);
      }

      // Ruled fallback: next gateway start MUST HOLD (never live-replace) with manifest + backups intact!
      await expect(upgradeStateOnGatewayStart(env, () => true)).rejects.toThrow(
        /HOLD: Unsettled paired state upgrade/i,
      );
      await cleanupSessionStateForTest();
      expect(fs.existsSync(manifestPath)).toBe(true);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
        entries: { live: string; backup: string }[];
      };
      expect(
        before.map(({ pathname }) =>
          readContent(manifest.entries.find((e) => e.live === pathname)!.backup),
        ),
      ).toEqual(content);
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
      /automatic rollback also failed.*HOLD: Unsettled paired state upgrade/i,
    );
    expect(spy).toHaveBeenCalled();
    expect(fs.existsSync(manifestPath)).toBe(true);
  });
});

it("refuses with named HOLD when direct Doctor recovery encounters a crashed half-pair", async () => {
  await withPreUpgradeStores({ main: "valid", later: "malformed-v43" }, async (stores, env) => {
    const before = captureFamilies(stores);
    const content = before.map(({ pathname }) => readContent(pathname));
    const manifestPath = path.join(stores.stateDir, ".upgrade-pair-rollback.json");
    await withMaintenance(async () => {
      await expect(prepareDoctorDatabaseMigrations(versionMigrations(stores, env))).rejects.toThrow(
        /malformed JSON/i,
      );
    });
    expect(fs.existsSync(manifestPath)).toBe(true);
    {
      using stateDb = new DatabaseSync(stores.state);
      stateDb.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION};`);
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
        /HOLD: Unsettled paired state upgrade/i,
      );
    });
    await cleanupSessionStateForTest();
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      entries: { live: string; backup: string }[];
    };
    expect(
      before.map(({ pathname }) =>
        readContent(manifest.entries.find((e) => e.live === pathname)!.backup),
      ),
    ).toEqual(content);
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
    const manifestPath = path.join(stores.stateDir, ".upgrade-pair-rollback.json");
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      entries: { live: string; backup: string }[];
    };
    const stateBackup = manifest.entries.find((e) => e.live === stores.state)!.backup;
    const mainBackup = manifest.entries.find((e) => e.live === stores.agents.main!)!.backup;
    const laterBackup = manifest.entries.find((e) => e.live === stores.agents.later!)!.backup;
    expect(readVersion(stateBackup)).toBe(39);
    expect(readVersion(mainBackup)).toBe(42);
    expect(readVersion(laterBackup)).toBe(42);
    using mainReader = new DatabaseSync(mainBackup, { readOnly: true });
    expect(
      mainReader
        .prepare("SELECT session_id FROM session_windows WHERE session_id = 'orphan-window'")
        .get(),
    ).toEqual({ session_id: "orphan-window" });
    expectBytesEqual(fs.readFileSync(mainBackup), before[1]!.bytes, mainBackup);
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
        /HOLD: Unsettled paired state upgrade|EIO: completion dir fsync failed/i,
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
      /HOLD: Unsettled paired state upgrade/i,
    );
    // Fresh Doctor restart and direct restore MUST BOTH refuse (in-product live replacement disabled)!
    await withMaintenance(async () => {
      await expect(prepareDoctorDatabaseMigrations(versionMigrations(stores, env))).rejects.toThrow(
        /HOLD: Unsettled paired state upgrade/i,
      );
    });
    const { restoreNonTrialPairRollback } = await import("../state/state-upgrade-pair-rollback.js");
    await expect(restoreNonTrialPairRollback(stores.stateDir, { info: () => {} })).rejects.toThrow(
      /HOLD: Unsettled paired state upgrade/i,
    );
    await cleanupSessionStateForTest();
    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(before.length).toBe(content.length);
  });
});

it("refuses with named HOLD on an unsettled pair even when an incompatible sibling is added", async () => {
  await withPreUpgradeStores({ main: "valid", later: "malformed-v43" }, async (stores, env) => {
    const manifestPath = path.join(stores.stateDir, ".upgrade-pair-rollback.json");
    await withMaintenance(async () => {
      await expect(prepareDoctorDatabaseMigrations(versionMigrations(stores, env))).rejects.toThrow(
        /malformed JSON/i,
      );
    });
    expect(fs.existsSync(manifestPath)).toBe(true);
    {
      using stateDb = new DatabaseSync(stores.state);
      stateDb.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION};`);
    }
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
        /HOLD: Unsettled paired state upgrade/i,
      );
    });
    await cleanupSessionStateForTest();
    expect(fs.existsSync(manifestPath)).toBe(true);
  });
});

it("captures an already-current agent target before Doctor's pre-backup repair can mutate it", async () => {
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
    const manifestPath = path.join(stores.stateDir, ".upgrade-pair-rollback.json");
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      entries: { live: string; backup: string }[];
    };
    const stateBackup = manifest.entries.find((e) => e.live === stores.state)!.backup;
    const mainBackup = manifest.entries.find((e) => e.live === stores.agents.main!)!.backup;
    expect(readVersion(stateBackup)).toBe(39);
    using mainReader = new DatabaseSync(mainBackup, { readOnly: true });
    expect(
      mainReader
        .prepare(
          "SELECT session_id FROM session_windows WHERE session_id = 'current-orphan-window'",
        )
        .get(),
    ).toEqual({ session_id: "current-orphan-window" });
    expectBytesEqual(fs.readFileSync(mainBackup), mainBefore, mainBackup);
  });
});

it("captures an already-current agent sibling even when shared state is already current", async () => {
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
    const manifestPath = path.join(stores.stateDir, ".upgrade-pair-rollback.json");
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      entries: { live: string; backup: string }[];
    };
    const mainBackup = manifest.entries.find((e) => e.live === stores.agents.main!)!.backup;
    using mainReader = new DatabaseSync(mainBackup, { readOnly: true });
    expect(
      mainReader
        .prepare("SELECT session_id FROM session_windows WHERE session_id = 'state-current-orphan'")
        .get(),
    ).toEqual({ session_id: "state-current-orphan" });
    expectBytesEqual(fs.readFileSync(mainBackup), mainBefore, mainBackup);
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
    // Ruled fallback: an unsettled deferred pair MUST HOLD on the next start until completed or recovered offline!
    await expect(upgradeStateOnGatewayStart(env, () => true)).rejects.toThrow(
      /HOLD: Unsettled paired state upgrade/i,
    );
    await cleanupSessionStateForTest();
    expect(fs.existsSync(manifestPath)).toBe(true);
  });
});

it("captures even a scoped-only agent group before pre-backup orphan repair runs", async () => {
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
    const manifestPath = path.join(stores.stateDir, ".upgrade-pair-rollback.json");
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      entries: { live: string; backup: string }[];
    };
    const healthyBackup = manifest.entries.find((e) => e.live === healthyPath)!.backup;
    expect(readVersion(healthyBackup)).toBe(26);
    using reader = new DatabaseSync(healthyBackup, { readOnly: true });
    expect(
      reader
        .prepare("SELECT session_id FROM session_windows WHERE session_id = 'scoped-orphan'")
        .get(),
    ).toEqual({ session_id: "scoped-orphan" });
    expectBytesEqual(fs.readFileSync(healthyBackup), healthyBefore, healthyBackup);
  });
});
