import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { withAgentDatabaseMaintenanceLease } from "../state/openclaw-agent-db-maintenance-lease.js";
import { ensureOpenClawAgentDatabaseSchema } from "../state/openclaw-agent-db-schema.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { getOpenClawAgentMigrationSchema } from "../state/openclaw-agent-schema-history.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "../state/openclaw-agent-schema.js";
import { withoutAgentTranscriptReportRuns } from "../state/openclaw-agent-transcript-report-runs-schema.js";
import {
  assertSeatOrigins,
  assertSeatOriginsBeforeStateUpgrade,
} from "../state/openclaw-seat-lineage-bridge.js";
import {
  repairDoctorStateSchema,
  repairDoctorStateSchemaAsync,
} from "../state/openclaw-state-db-doctor-repair.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "../state/openclaw-state-schema.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { backupDoctorMigrationDatabases } from "./doctor-migration-backup.js";
import { withMaintenance } from "./doctor-schema-migrations.test-support.js";

const SEAT_AGENT_50 = withoutAgentTranscriptReportRuns(OPENCLAW_AGENT_SCHEMA_SQL);
const REFUSED = /origin cannot be told/u;
const RETIRED_INDEX = `CREATE INDEX idx_meeting_transcript_sessions_id
  ON meeting_transcript_sessions(session_id, started_at DESC);`;
const UNNORMALIZED = `CREATE TABLE loose_text(value TEXT);
  INSERT INTO loose_text VALUES (x'6b657074');`;

const inPlace = async (pathname: string) => pathname;

type JournalMode = "WAL" | "DELETE";

function create(
  pathname: string,
  sql: string,
  version: number,
  journal: JournalMode,
  role: string,
  agentId?: string,
) {
  fs.mkdirSync(path.dirname(pathname), { recursive: true });
  const db = new DatabaseSync(pathname);
  db.exec(
    `PRAGMA journal_mode = ${journal}; ${sql} ${UNNORMALIZED} PRAGMA user_version = ${version};`,
  );
  db.prepare(
    `INSERT INTO schema_meta(meta_key, role, schema_version, agent_id, created_at, updated_at)
     VALUES ('primary', ?, ?, ?, 1, 1)`,
  ).run(role, version, agentId ?? null);
  db.close();
  return pathname;
}

const createState = (pathname: string, version: number, journal: JournalMode) =>
  create(pathname, OPENCLAW_STATE_SCHEMA_SQL + RETIRED_INDEX, version, journal, "global");
const createAgent = (
  pathname: string,
  version: number,
  journal: JournalMode,
  sql = SEAT_AGENT_50,
) => create(pathname, sql, version, journal, "agent", "main");

function register(statePath: string, agentPath: string) {
  const db = new DatabaseSync(statePath);
  db.prepare(
    "INSERT INTO agent_databases(agent_id, path, schema_version, last_seen_at) VALUES ('main', ?, 50, 1)",
  ).run(agentPath);
  db.close();
}

const bytes = (...paths: string[]) => paths.map((pathname) => fs.readFileSync(pathname));

describe.each(["WAL", "DELETE"] as const)("seat lineage bridge from %s mode", (journal) => {
  it("refuses a mixed shared database at a plain open", () =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const pathname = createState(state.statePath("state", "openclaw.sqlite"), 42, journal);
      const before = bytes(pathname);
      expect(() => openOpenClawStateDatabase({ env: state.env })).toThrow(REFUSED);
      await closeOpenClawStateDatabaseAsync();
      expect(bytes(pathname)).toEqual(before);
    }));

  it("leaves an older agent database to Doctor at a plain open", () =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const pathname = createAgent(
        path.join(state.agentDir("main"), "openclaw-agent.sqlite"),
        49,
        journal,
      );
      const before = bytes(pathname);
      expect(() => openOpenClawAgentDatabase({ agentId: "main", env: state.env })).toThrow(
        /run openclaw doctor --fix/u,
      );
      await closeOpenClawStateDatabaseAsync();
      expect(bytes(pathname)).toEqual(before);
    }));

  it.each(["doctor", "readability", "indexes", "version"] as const)(
    "refuses a mixed shared database before the %s repair writes",
    (scope) =>
      withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const pathname = createState(state.statePath("state", "openclaw.sqlite"), 42, journal);
        const before = bytes(pathname);
        const messages = async (run: () => unknown) => {
          try {
            return JSON.stringify(await run());
          } catch (error) {
            return String(error);
          }
        };
        await withMaintenance(async () => {
          expect(await messages(() => repairDoctorStateSchema({ env: state.env }, scope))).toMatch(
            REFUSED,
          );
          expect(
            await messages(() => repairDoctorStateSchemaAsync({ env: state.env }, scope)),
          ).toMatch(REFUSED);
        });
        expect(bytes(pathname)).toEqual(before);
      }),
  );

  it("refuses a mixed agent database before its text is normalized", () =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const pathname = createAgent(
        path.join(state.agentDir("main"), "openclaw-agent.sqlite"),
        49,
        journal,
      );
      const before = bytes(pathname);
      await withMaintenance(() =>
        withAgentDatabaseMaintenanceLease({ env: state.env }, async () => {
          const db = new DatabaseSync(pathname);
          try {
            expect(() =>
              ensureOpenClawAgentDatabaseSchema(db, {
                agentId: "main",
                path: pathname,
                env: state.env,
              }),
            ).toThrow(REFUSED);
          } finally {
            db.close();
          }
        }),
      );
      await closeOpenClawStateDatabaseAsync();
      expect(bytes(pathname)).toEqual(before);
    }));

  it.each([
    ["a seat's", SEAT_AGENT_50],
    ["upstream's", getOpenClawAgentMigrationSchema(50)],
  ])("brings %s agent 50 to the same 52 and keeps its rows", (_origin, sql) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const pathname = createAgent(
        path.join(state.agentDir("main"), "openclaw-agent.sqlite"),
        50,
        journal,
        sql,
      );
      const fresh = new DatabaseSync(":memory:");
      fresh.exec(OPENCLAW_AGENT_SCHEMA_SQL);
      const names = (db: DatabaseSync) =>
        db
          .prepare(
            "SELECT type, name FROM sqlite_schema WHERE name != 'loose_text' AND name NOT LIKE 'sqlite_%' ORDER BY type, name",
          )
          .all();
      const kept = "SELECT * FROM cache_entries";
      const db = new DatabaseSync(pathname);
      try {
        db.exec(
          "INSERT INTO cache_entries(scope, key, value_json, updated_at) VALUES ('kept', 'row', '{}', 1);",
        );
        const before = db.prepare(kept).all();
        await withMaintenance(() =>
          withAgentDatabaseMaintenanceLease({ env: state.env }, async () => {
            ensureOpenClawAgentDatabaseSchema(db, {
              agentId: "main",
              path: pathname,
              env: state.env,
            });
          }),
        );
        expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 52 });
        expect(names(db)).toEqual(names(fresh));
        expect(db.prepare(kept).all()).toEqual(before);
        expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      } finally {
        db.close();
        fresh.close();
      }
      await closeOpenClawStateDatabaseAsync();
    }),
  );

  it("refuses before the backup that runs under a Doctor authority", () =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const pathname = createState(state.statePath("state", "openclaw.sqlite"), 42, journal);
      const before = bytes(pathname);
      await expect(
        backupDoctorMigrationDatabases({
          env: state.env,
          pendingDatabasePaths: [pathname],
          databasePaths: [pathname],
          sqliteAuthority: { assertCurrent() {} },
        }),
      ).rejects.toThrow(REFUSED);
      expect(bytes(pathname)).toEqual(before);
      expect(
        fs.readdirSync(path.dirname(pathname)).filter((name) => name.endsWith(".bak")),
      ).toEqual([]);
    }));

  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "refuses while a registered agent database cannot be looked at",
    () =>
      withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const statePath = createState(state.statePath("state", "openclaw.sqlite"), 43, journal);
        const agentPath = createAgent(
          path.join(state.agentDir("main"), "openclaw-agent.sqlite"),
          50,
          journal,
        );
        register(statePath, agentPath);
        const before = bytes(statePath, agentPath);
        const locked = path.dirname(agentPath);
        fs.chmodSync(locked, 0o000);
        try {
          await expect(assertSeatOrigins(statePath, [agentPath], inPlace)).rejects.toThrow(REFUSED);
          const db = new DatabaseSync(statePath, { readOnly: true });
          try {
            expect(() => assertSeatOriginsBeforeStateUpgrade(db, 43)).toThrow(REFUSED);
          } finally {
            db.close();
          }
          expect(() => openOpenClawStateDatabase({ env: state.env })).toThrow(REFUSED);
          await expect(
            backupDoctorMigrationDatabases({
              env: state.env,
              pendingDatabasePaths: [statePath],
              databasePaths: [statePath, agentPath],
            }),
          ).rejects.toThrow(REFUSED);
        } finally {
          fs.chmodSync(locked, 0o700);
          await closeOpenClawStateDatabaseAsync();
        }
        expect(bytes(statePath, agentPath)).toEqual(before);
        fs.rmSync(locked, { recursive: true });
        await expect(assertSeatOrigins(statePath, [agentPath], inPlace)).resolves.toBeUndefined();
      }),
  );
});
