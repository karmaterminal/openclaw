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
import { prepareDoctorDatabaseMigrations } from "./doctor-schema-migrations.js";
import { withMaintenance } from "./doctor-schema-migrations.test-support.js";

type Stores = { stateDir: string; state: string; agents: Record<string, string> };

async function withPreUpgradeStores(
  agents: Record<string, "valid" | "unsupported">,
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
      database.exec(shape === "valid" ? schema : withoutAgentToolUsage(schema));
      database.exec(`PRAGMA journal_mode = WAL;
        PRAGMA user_version = 42;
        INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
          VALUES ('primary', 'agent', 42, '${agentId}', 1, 1);
        INSERT OR IGNORE INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);
        INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
          VALUES ('agent:${agentId}:main', 'kept', '{"sessionId":"kept","updatedAt":1}', 1);
        UPDATE session_nodes SET entry_valid = 1;`);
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

it("records the pre-upgrade pair that restores state and agents after a later agent fails", async () => {
  await withPreUpgradeStores({ main: "valid", later: "valid" }, async (stores, env) => {
    const before = captureFamilies(stores);
    const content = before.map(({ pathname }) => readContent(pathname));
    const migrate = agentSchema.ensureOpenClawAgentDatabaseSchemaSteps;
    const failing = fs.realpathSync(stores.agents.later!);
    using failure = vi
      .spyOn(agentSchema, "ensureOpenClawAgentDatabaseSchemaSteps")
      .mockImplementation((database, options) => {
        if (database.location() === failing) {
          throw new Error("synthetic agent migration failure after the state migration");
        }
        return migrate(database, options);
      });
    await withMaintenance(async () => {
      await expect(prepareDoctorDatabaseMigrations(versionMigrations(stores, env))).rejects.toThrow(
        /synthetic agent migration failure/,
      );
    });
    expect(failure).toHaveBeenCalledTimes(2);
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
