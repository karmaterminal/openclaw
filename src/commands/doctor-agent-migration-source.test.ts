import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { expectBytesEqual } from "../../test/helpers/file-snapshots.js";
import { resolveCliStartupPolicy } from "../cli/command-startup-policy.js";
import { bootstrapGatewayRun } from "../cli/gateway-cli/run-command.js";
import { resolveGatewayStartupFailureExitCode } from "../cli/gateway-cli/startup-maintenance.js";
import { testApi as configGuardTestApi } from "../cli/program/config-guard.js";
import * as serviceInstallation from "../cli/run-main-service-installation.js";
import { createGatewayDispatchStartupTrace } from "../cli/startup-trace.js";
import { writeOpenClawConfig } from "../config/test-helpers.js";
import { bindFreshClientCredentialStore } from "../infra/client-credential-migration.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { withAgentDatabaseStartupAdmission } from "../state/agent-database-startup.js";
import { withLiveStateReads } from "../state/artifact-preserving-state-reads.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import * as agentSchema from "../state/openclaw-agent-db-schema.js";
import { getOpenClawAgentMigrationSchema } from "../state/openclaw-agent-schema-history.js";
import { withoutAgentToolUsage } from "../state/openclaw-agent-tool-usage-schema.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import { getOpenClawStatePredecessorSchema } from "../state/openclaw-state-schema-runtime.js";
import { upgradeStateOnGatewayStart } from "../state/state-upgrade-startup.js";
import { cleanupSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import { withDoctorConfigPreflightHome } from "./doctor-config-preflight.test-support.js";

vi.mock("../cli/run-main-service-installation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof serviceInstallation>()),
  readOwnGatewayServiceCommand: vi.fn(),
}));
const test = it.runIf(process.platform === "linux");

afterEach(async () => {
  await cleanupSessionStateForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const runtime = {
  log: vi.fn(),
  error: vi.fn(),
  exit(code: number): never {
    throw new Error(`unexpected exit ${code}`);
  },
};

type Stores = { state: string; agents: Record<string, string> };

async function withPreUpgradeStores(
  agents: Record<string, "valid" | "unsupported">,
  run: (stores: Stores) => Promise<void>,
) {
  await withDoctorConfigPreflightHome(async (home) => {
    const stateDir = path.join(home, ".openclaw");
    await writeOpenClawConfig(home, {
      gateway: { mode: "local" },
      plugins: { enabled: false },
      meta: { migrations: { webhookListeners: true } },
      agents: {
        defaults: { workspace: path.join(home, "workspace") },
        list: Object.keys(agents).map((id, index) => ({ id, default: index === 0 })),
      },
    });
    const stores: Stores = { state: path.join(stateDir, "state", "openclaw.sqlite"), agents: {} };
    fs.mkdirSync(path.dirname(stores.state), { recursive: true });
    {
      using state = new DatabaseSync(stores.state);
      state.exec(getOpenClawStatePredecessorSchema(39));
      state.exec(`PRAGMA journal_mode = WAL;
        PRAGMA user_version = 39;
        INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
          VALUES ('primary', 'global', 39, 1, 1);
        INSERT INTO config_machine_state VALUES ('state.schema.contentVersion', '39', 1);`);
      runSqliteImmediateTransactionSync(state, () =>
        bindFreshClientCredentialStore(state, { env: process.env, path: stores.state }),
      );
    }
    for (const [agentId, shape] of Object.entries(agents)) {
      const pathname = path.join(stateDir, "agents", agentId, "agent", "openclaw-agent.sqlite");
      fs.mkdirSync(path.dirname(pathname), { recursive: true });
      using agent = new DatabaseSync(pathname);
      const schema = getOpenClawAgentMigrationSchema(42);
      agent.exec(shape === "valid" ? schema : withoutAgentToolUsage(schema));
      agent.exec(`PRAGMA journal_mode = WAL;
        PRAGMA user_version = 42;
        INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
          VALUES ('primary', 'agent', 42, '${agentId}', 1, 1);
        INSERT OR IGNORE INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);
        INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
          VALUES ('agent:${agentId}:main', 'kept', '{"sessionId":"kept","updatedAt":1}', 1);
        UPDATE session_nodes SET entry_valid = 1;`);
      stores.agents[agentId] = pathname;
    }
    vi.stubEnv("OPENCLAW_SERVICE_MARKER", "openclaw");
    vi.stubEnv("OPENCLAW_SERVICE_KIND", "gateway");
    vi.mocked(serviceInstallation.readOwnGatewayServiceCommand).mockResolvedValue({
      programArguments: ["node", "openclaw", "gateway"],
    });
    await run(stores);
  });
}

function captureFamilies(stores: Stores) {
  return [stores.state, ...Object.values(stores.agents)].map((pathname) => ({
    pathname,
    entries: fs.readdirSync(path.dirname(pathname)).toSorted(),
    bytes: fs.readFileSync(pathname),
  }));
}

async function expectFamiliesUnchanged(
  stores: Stores,
  before: ReturnType<typeof captureFamilies>,
) {
  await cleanupSessionStateForTest();
  for (const [index, family] of captureFamilies(stores).entries()) {
    expect(
      family.entries.filter((name) => !/-(wal|shm)$/.test(name)),
      family.pathname,
    ).toEqual(before[index]!.entries);
    expect(fs.statSync(`${family.pathname}-wal`, { throwIfNoEntry: false })?.size ?? 0).toBe(0);
    expectBytesEqual(family.bytes, before[index]!.bytes, family.pathname);
  }
  expect(
    fs.existsSync(path.join(path.dirname(path.dirname(stores.state)), "session-sqlite-migration-runs")),
  ).toBe(false);
}

function readVersion(pathname: string) {
  using database = new DatabaseSync(pathname, { readOnly: true });
  return database.prepare("PRAGMA user_version").get()?.user_version;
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
        const select = database.prepare(`SELECT * FROM "${String(name)}"`);
        const order = select
          .columns()
          .map((_, index) => index + 1)
          .join(", ");
        return database.prepare(`SELECT * FROM "${String(name)}" ORDER BY ${order}`).all();
      }),
  };
}

async function activate() {
  configGuardTestApi.resetConfigGuardStateForTests();
  const argv = ["node", "openclaw", "gateway", "run"];
  await withAgentDatabaseStartupAdmission(
    () =>
      withLiveStateReads(() =>
        bootstrapGatewayRun({
          opts: {},
          runtime,
          commandPath: ["gateway", "run"],
          startupPolicy: resolveCliStartupPolicy({
            argv,
            commandPath: ["gateway", "run"],
            jsonOutputMode: false,
          }),
          startupTrace: createGatewayDispatchStartupTrace(argv, "cli.main"),
        }),
      ),
    { deferInspections: false },
  );
}

test("refuses an unsupported agent store before activation migrates either database", async () => {
  await withPreUpgradeStores({ main: "valid", broken: "unsupported" }, async (stores) => {
    const before = captureFamilies(stores);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const failure = await activate().catch((error: unknown) => error);
      expect(String(failure)).toContain("missing table agent_tool_usage");
      expect(resolveGatewayStartupFailureExitCode(failure)).toBe(78);
      await expectFamiliesUnchanged(stores, before);
    }
  });
});

test("refuses an unsupported agent store before gateway start migrates either database", async () => {
  await withPreUpgradeStores({ main: "valid", broken: "unsupported" }, async (stores) => {
    vi.stubEnv("OPENCLAW_SERVICE_KIND", "");
    const before = captureFamilies(stores);
    await expect(upgradeStateOnGatewayStart(process.env, () => true)).rejects.toThrow(
      /missing table agent_tool_usage/,
    );
    await expectFamiliesUnchanged(stores, before);
  });
});

test("restores the recorded pre-upgrade pair after an agent fails once state migrated", async () => {
  await withPreUpgradeStores({ main: "valid", later: "valid" }, async (stores) => {
    const before = captureFamilies(stores);
    const content = before.map(({ pathname }) => readContent(pathname));
    const migrate = agentSchema.ensureOpenClawAgentDatabaseSchemaSteps;
    vi.spyOn(agentSchema, "ensureOpenClawAgentDatabaseSchemaSteps").mockImplementation(
      (database, options) => {
        if (database.location() === fs.realpathSync(stores.agents.later!)) {
          throw new Error("synthetic agent migration failure after the state migration");
        }
        return migrate(database, options);
      },
    );
    const failure = await activate().catch((error: unknown) => error);
    expect(String(failure)).toContain("synthetic agent migration failure");
    expect(resolveGatewayStartupFailureExitCode(failure)).toBe(78);
    expect(readVersion(stores.state)).toBe(OPENCLAW_STATE_SCHEMA_VERSION);
    expect(readVersion(stores.agents.main!)).toBe(OPENCLAW_AGENT_SCHEMA_VERSION);
    expect(readVersion(stores.agents.later!)).toBe(42);

    const runs = path.join(path.dirname(path.dirname(stores.state)), "session-sqlite-migration-runs");
    const manifests = fs.readdirSync(runs).map((name) => JSON.parse(fs.readFileSync(path.join(runs, name), "utf8")));
    expect(manifests).toHaveLength(1);
    expect(manifests[0].completedAt).toBeUndefined();
    const moves = manifests[0].targets.map(
      (target: { sqlitePath: string; completedMoves: { archivePath: string }[] }) => ({
        sqlitePath: target.sqlitePath,
        archivePath: target.completedMoves[0]!.archivePath,
      }),
    );
    expect(moves.map(({ sqlitePath }: { sqlitePath: string }) => sqlitePath).toSorted()).toEqual(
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
