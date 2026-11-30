// Continuation (karmaterminal): agent schema 26 has two histories. Upstream's 26 → 46 run is
// covered by declared table scopes; the fleet's own 26 also crosses upstream's step 26, which
// declares none, so Doctor must keep a full image for it. The fleet-shaped 39, the jump-13 41 and
// the cont-v7/v8 fleet's 42 likewise sit above their physical shape (38, 40 and 41), so their runs
// cross upstream steps their marker's scope omits and Doctor keeps a full image for them too.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { readCapturedAgentSchema } from "../state/openclaw-agent-db.schema-bridge.test-support.js";
import { AGENT_JSON_PREDICATE_COLUMNS } from "../state/openclaw-agent-json-predicate-schema.js";
import { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { backupDoctorMigrationDatabases } from "./doctor-migration-backup.js";

// These fixtures isolate backup selection; historical schema repair has its own owner tests.
vi.mock("../state/openclaw-state-db-fast-path.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/openclaw-state-db-fast-path.js")>()),
  needsOpenClawStateDatabaseSchemaRepair: () => false,
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function seedSchema26(databasePath: string, history: "fleet" | "upstream") {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  using database = new DatabaseSync(databasePath);
  const predicateColumns =
    history === "upstream"
      ? AGENT_JSON_PREDICATE_COLUMNS.session_nodes.map((column) => `, ${column} TEXT`).join("")
      : "";
  database.exec(`
    PRAGMA user_version = 26;
    CREATE TABLE schema_meta (schema_version INTEGER NOT NULL) STRICT;
    CREATE TABLE session_nodes (session_key TEXT PRIMARY KEY${predicateColumns}) STRICT;
    INSERT INTO schema_meta VALUES (26);
  `);
  if (history === "fleet") {
    database.exec(
      "CREATE TABLE session_recipient_authority (session_key TEXT PRIMARY KEY, epoch TEXT NOT NULL) STRICT;",
    );
  }
}

it.each([
  ["fleet", false],
  ["upstream", true],
] as const)("backs up a %s schema-26 agent database scoped: %s", async (history, scoped) => {
  const stateDir = tempDirs.make("openclaw-doctor-fleet-backup-");
  const shared = path.join(stateDir, "state", "openclaw.sqlite");
  const agent = path.join(stateDir, "agents", "main", "openclaw-agent.sqlite");
  const configPath = path.join(stateDir, "openclaw.json");
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  new DatabaseSync(shared).close();
  seedSchema26(agent, history);
  fs.writeFileSync(configPath, "{}\n");
  const maintenance = createOpenClawDatabaseMaintenanceScope({
    schemaMaintenance: true,
    assertOwnerCurrent: () => {},
  });
  try {
    await maintenance.run(() =>
      backupDoctorMigrationDatabases({
        versionMigrationsOnly: true,
        env: {
          ...process.env,
          OPENCLAW_STATE_DIR: stateDir,
          OPENCLAW_CONFIG_PATH: configPath,
          OPENCLAW_UPDATE_IN_PROGRESS: undefined,
          OPENCLAW_UPDATE_POST_CORE_CONVERGENCE: undefined,
          OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE: undefined,
        },
        pendingDatabasePaths: [agent],
        pendingMigrations: [
          {
            kind: "agent",
            path: agent,
            foundVersion: 26,
            supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
          },
        ],
        databasePaths: [agent],
      }),
    );
  } finally {
    await maintenance.close();
  }

  const backups = fs
    .readdirSync(path.dirname(agent))
    .filter((name) => name.startsWith(`${path.basename(agent)}.pre-startup-migration-`));
  expect(backups).toHaveLength(1);
  expect(backups[0]!.endsWith(".scoped.bak")).toBe(scoped);
});

function seedCaptured(databasePath: string, fixture: string, version: number, authority: boolean) {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  using database = new DatabaseSync(databasePath);
  database.exec(readCapturedAgentSchema(fixture));
  // Upstream #200533: a present AUTOINCREMENT session_pending_inputs table makes any crossing of
  // 43 keep a full image; these stores predate optional pending-input first use.
  database.exec("DROP TABLE session_pending_inputs");
  database.exec(`PRAGMA user_version = ${version};`);
  database
    .prepare(
      "INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at) VALUES ('primary', 'agent', ?, 'main', 1, 1)",
    )
    .run(version);
  if (authority) {
    database
      .prepare(
        "INSERT INTO session_recipient_authority (session_key, epoch, created_at, updated_at) VALUES (?, ?, 1, 2)",
      )
      .run("agent:main:retained", "55555555-5555-4555-8555-555555555555");
  }
}

// Ronan's j14 ruling: shapes are told apart by their markers, so each history keeps the backup its
// physical crossing needs.
it.each([
  ["the fleet's 38", "openclaw-agent-schema-v38-fleet.sql", 38, true, true],
  ["the fleet-shaped 39", "openclaw-agent-schema-v38-fleet.sql", 39, true, false],
  ["upstream's 39", "openclaw-agent-schema-v39.sql", 39, false, true],
  ["upstream's 40", "openclaw-agent-schema-v40.sql", 40, false, true],
  ["upstream's 41", "openclaw-agent-schema-v41.sql", 41, false, true],
  ["the jump-13 41", "openclaw-agent-schema-v41-jump13.sql", 41, true, false],
  // cont-v9: upstream's own 42 keeps its scope; the cont-v7/v8 fleet's 42 sits above its shape (41).
  ["upstream's 42", "openclaw-agent-schema-v42.sql", 42, false, true],
  ["the cont-v7/v8 fleet's 42", "openclaw-agent-schema-v42-fleet.sql", 42, true, false],
] as const)(
  "backs up %s agent database scoped: %s",
  async (_history, fixture, foundVersion, authority, scoped) => {
    const stateDir = tempDirs.make("openclaw-doctor-bridge-backup-");
    const shared = path.join(stateDir, "state", "openclaw.sqlite");
    const agent = path.join(stateDir, "agents", "main", "openclaw-agent.sqlite");
    const configPath = path.join(stateDir, "openclaw.json");
    fs.mkdirSync(path.dirname(shared), { recursive: true });
    new DatabaseSync(shared).close();
    seedCaptured(agent, fixture, foundVersion, authority);
    fs.writeFileSync(configPath, "{}\n");
    const maintenance = createOpenClawDatabaseMaintenanceScope({
      schemaMaintenance: true,
      assertOwnerCurrent: () => {},
    });
    try {
      await maintenance.run(() =>
        backupDoctorMigrationDatabases({
          versionMigrationsOnly: true,
          env: {
            ...process.env,
            OPENCLAW_STATE_DIR: stateDir,
            OPENCLAW_CONFIG_PATH: configPath,
            OPENCLAW_UPDATE_IN_PROGRESS: undefined,
            OPENCLAW_UPDATE_POST_CORE_CONVERGENCE: undefined,
            OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE: undefined,
          },
          pendingDatabasePaths: [agent],
          pendingMigrations: [
            {
              kind: "agent",
              path: agent,
              foundVersion,
              supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
            },
          ],
          databasePaths: [agent],
        }),
      );
    } finally {
      await maintenance.close();
    }

    const backups = fs
      .readdirSync(path.dirname(agent))
      .filter((name) => name.startsWith(`${path.basename(agent)}.pre-startup-migration-`));
    expect(backups).toHaveLength(1);
    expect(backups[0]!.endsWith(".scoped.bak")).toBe(scoped);
  },
);
