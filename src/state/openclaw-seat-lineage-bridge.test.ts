import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { getOpenClawAgentMigrationSchema } from "./openclaw-agent-schema-history.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";
import {
  agentTranscriptReportRunsSql,
  withoutAgentTranscriptReportRuns,
} from "./openclaw-agent-transcript-report-runs-schema.js";
import {
  assertSeatAgentOrigin,
  assertSeatOrigins,
  assertSeatOriginsBeforeStateUpgrade,
  assertSeatStateOrigin,
  readAgentOriginVersion,
} from "./openclaw-seat-lineage-bridge.js";
import { stateContinuationLineageMigration } from "./openclaw-state-db-schema-v44-continuation-lineage.js";
import { getOpenClawStatePredecessorSchema } from "./openclaw-state-schema-runtime.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";

const RETIRED_INDEX = `CREATE INDEX idx_meeting_transcript_sessions_id
  ON meeting_transcript_sessions(session_id, started_at DESC);`;
const SEAT_AGENT_50 = withoutAgentTranscriptReportRuns(OPENCLAW_AGENT_SCHEMA_SQL);
const REFUSED = /origin cannot be told/u;

const inPlace = async (pathname: string) => pathname;
const open: DatabaseSync[] = [];
const dirs: string[] = [];

function database(sql: string, pathname = ":memory:"): DatabaseSync {
  const db = new DatabaseSync(pathname);
  open.push(db);
  db.exec(sql);
  return db;
}

function hasRetiredIndex(db: DatabaseSync): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'idx_meeting_transcript_sessions_id'")
      .get() !== undefined
  );
}

const upstreamState = (extra = "") => database(getOpenClawStatePredecessorSchema(43) + extra);
const seatState = (extra = "") => database(OPENCLAW_STATE_SCHEMA_SQL + RETIRED_INDEX + extra);

afterEach(() => {
  for (const db of open.splice(0)) {
    db.close();
  }
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("seat lineage bridge", () => {
  it("accepts both known shapes of state 43", () => {
    expect(() => assertSeatStateOrigin(upstreamState(), "state", 43)).not.toThrow();
    expect(() => assertSeatStateOrigin(seatState(), "state", 43)).not.toThrow();
  });

  it.each([
    [
      "a seat store without the retired index",
      "seat",
      "DROP INDEX idx_meeting_transcript_sessions_id;",
    ],
    ["a seat store without one lineage table", "seat", "DROP TABLE delivery_adoption_receipts;"],
    [
      "a seat store without one lineage column",
      "seat",
      "ALTER TABLE continuation_records DROP COLUMN obligation_state;",
    ],
    ["an upstream store with the retired index", "upstream", RETIRED_INDEX],
    [
      "an upstream store with one lineage column",
      "upstream",
      "ALTER TABLE subagent_runs ADD COLUMN owner_lineage_id TEXT;",
    ],
  ])("refuses %s", (_name, origin, change) => {
    const db = origin === "seat" ? seatState(change) : upstreamState(change);
    expect(() => assertSeatStateOrigin(db, "state", 43)).toThrow(REFUSED);
  });

  it.each([39, 42])("refuses lineage state at version %i", (version) => {
    expect(() => assertSeatStateOrigin(seatState(), "state", version)).toThrow(REFUSED);
  });

  it("leaves versions older than any seat to the ordinary upgrade", () => {
    expect(() => assertSeatStateOrigin(seatState(), "state", 38)).not.toThrow();
  });

  it("retires the index on a seat's 43 without touching its records", () => {
    const db = seatState(`
      INSERT INTO continuation_records(record_id, kind, owner_session_key, revision, status, phase,
        created_at, updated_at, state_json, terminal_notice_pending)
      VALUES ('kept', 'delegate', 'agent:main:s', 1, 'queued',
        'Held after session reset: payload released', 1, 1, '{}', 'delegate-spawn-interrupted');`);
    const rows = () => db.prepare("SELECT * FROM continuation_records").all();
    const before = rows();

    expect(stateContinuationLineageMigration.migrate(db, 43)).toBe(true);

    expect(rows()).toEqual(before);
    expect(hasRetiredIndex(db)).toBe(false);
  });

  it("tells a seat's agent 50 from upstream's", () => {
    const upstream = (version: number) => database(getOpenClawAgentMigrationSchema(version));
    const seat = database(SEAT_AGENT_50);
    for (const version of [42, 49, 50, 51]) {
      const db = upstream(version);
      expect(() => assertSeatAgentOrigin(db, "agent", version)).not.toThrow();
      expect(readAgentOriginVersion(db, version)).toBe(version);
    }
    expect(() => assertSeatAgentOrigin(seat, "agent", 50)).not.toThrow();
    expect(readAgentOriginVersion(seat, 50)).toBe(49);
  });

  it.each([
    ["upstream's 49 marked 50", getOpenClawAgentMigrationSchema(49), 50],
    ["upstream's 50 marked 49", getOpenClawAgentMigrationSchema(50), 49],
    ["upstream's 50 marked 51", getOpenClawAgentMigrationSchema(50), 51],
    ["authority marked 50", getOpenClawAgentMigrationSchema(51), 50],
    [
      "authority without report tables marked 51",
      withoutAgentTranscriptReportRuns(getOpenClawAgentMigrationSchema(51)),
      51,
    ],
    [
      "authority without report tables marked 50",
      withoutAgentTranscriptReportRuns(getOpenClawAgentMigrationSchema(51)),
      50,
    ],
    ["a seat's 50 marked 48", SEAT_AGENT_50, 48],
    ["a seat's 50 marked 49", SEAT_AGENT_50, 49],
    ["a seat's 50 marked 51", SEAT_AGENT_50, 51],
    ["a seat's 50 with upstream's report tables", OPENCLAW_AGENT_SCHEMA_SQL, 50],
    [
      "a seat's 50 with one report table",
      `${SEAT_AGENT_50}
      CREATE TABLE transcript_report_runs(id TEXT);`,
      50,
    ],
    [
      "a seat's 50 without one lineage table",
      `${SEAT_AGENT_50}
      DROP TABLE transcript_event_owner_lineage;`,
      50,
    ],
    [
      "a seat's 50 without the authority table",
      `${SEAT_AGENT_50}
      DROP TABLE session_recipient_authority;`,
      50,
    ],
    [
      "report tables alone at 49",
      `${getOpenClawAgentMigrationSchema(49)}
      ${agentTranscriptReportRunsSql()}`,
      49,
    ],
  ])("refuses %s", (_name, sql, version) => {
    expect(() => assertSeatAgentOrigin(database(sql), "agent", version)).toThrow(REFUSED);
  });

  it("checks the registered agents before the shared database is upgraded", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-seat-bridge-"));
    dirs.push(dir);
    const statePath = path.join(dir, "state", "openclaw.sqlite");
    const agentPath = path.join(dir, "agents", "main", "agent", "openclaw-agent.sqlite");
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.mkdirSync(path.dirname(agentPath), { recursive: true });
    const agent = database(`${SEAT_AGENT_50} PRAGMA user_version = 50;`, agentPath);
    const state = database(OPENCLAW_STATE_SCHEMA_SQL + RETIRED_INDEX, statePath);
    state
      .prepare(
        "INSERT INTO agent_databases(agent_id, path, schema_version, last_seen_at) VALUES ('main', ?, 50, 1)",
      )
      .run(agentPath);

    expect(() => assertSeatOriginsBeforeStateUpgrade(state, 43)).not.toThrow();
    await expect(assertSeatOrigins(statePath, [agentPath], inPlace)).resolves.toBeUndefined();

    agent.exec("DROP TABLE transcript_event_owner_lineage;");
    expect(() => assertSeatOriginsBeforeStateUpgrade(state, 43)).toThrow(REFUSED);
    expect(() => assertSeatOriginsBeforeStateUpgrade(state, 38)).toThrow(REFUSED);
    await expect(assertSeatOrigins(statePath, [agentPath], inPlace)).rejects.toThrow(REFUSED);
  });
});
