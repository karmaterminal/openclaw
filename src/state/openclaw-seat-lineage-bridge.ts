import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { SqliteSchemaMismatchError } from "../infra/sqlite-schema-issues.js";
import { readSqliteUserVersion } from "../infra/sqlite-user-version.js";
import { AGENT_CONTINUATION_LINEAGE_TABLES } from "./openclaw-agent-continuation-lineage-schema.js";
import {
  hasUnavailableMissingSqlitePath,
  readAgentDatabasePreflightTargets,
} from "./openclaw-agent-db-registry.read.js";
import { RECIPIENT_AUTHORITY_TABLE } from "./openclaw-agent-recipient-authority-schema.js";
import { getOpenClawAgentMigrationSchema } from "./openclaw-agent-schema-history.js";
import { TRANSCRIPT_REPORT_RUN_TABLES } from "./openclaw-agent-transcript-report-runs-schema.js";
import {
  AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
  AGENT_TOOL_USAGE_SCHEMA_VERSION,
  AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { tableExists, tableHasColumn } from "./openclaw-state-db-schema-helpers.js";
import {
  type LineagePresence,
  readStateLineagePresence,
  summarizePresence,
} from "./openclaw-state-db-schema-v44-continuation-lineage.js";

const RETIRED_MEETING_INDEX = "idx_meeting_transcript_sessions_id";
const OLDEST_SEAT_STATE_VERSION = 39;
/** The seats' builds gave this number to authority plus lineage; upstream gave it to report runs. */
const SEAT_AGENT_VERSION = 50;

function hasRetiredMeetingIndex(db: DatabaseSync): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = ?")
      .get(RETIRED_MEETING_INDEX) !== undefined
  );
}

function refuse(pathname: string, version: number, detail: string): never {
  throw new SqliteSchemaMismatchError(
    `OpenClaw database ${pathname} is marked as schema version ${version} but ${detail}. Its origin cannot be told, so nothing was changed. Keep the Gateway stopped and restore the matching backup.`,
  );
}

/** False only when the file is proved absent; a file that can't be looked at refuses. */
function isPresent(pathname: string): boolean {
  if (existsSync(pathname)) {
    return true;
  }
  if (hasUnavailableMissingSqlitePath(pathname)) {
    throw new SqliteSchemaMismatchError(
      `OpenClaw database ${pathname} cannot be inspected. Its origin cannot be told, so nothing was changed. Keep the Gateway stopped and make its folder readable again.`,
    );
  }
  return false;
}

export function assertSeatStateOrigin(db: DatabaseSync, pathname: string, version: number): void {
  if (version > 43 || version < OLDEST_SEAT_STATE_VERSION) {
    return;
  }
  const lineage = readStateLineagePresence(db);
  if (version < 43 && lineage !== "none") {
    refuse(pathname, version, "already holds continuation lineage state");
  }
  if (version === 43) {
    if (lineage === "partial") {
      refuse(pathname, version, "holds only part of the continuation lineage state");
    }
    const indexExpected = lineage === "all" && tableExists(db, "meeting_transcript_sessions");
    if (hasRetiredMeetingIndex(db) !== indexExpected) {
      refuse(
        pathname,
        version,
        `its ${RETIRED_MEETING_INDEX} index does not fit its continuation lineage state`,
      );
    }
  }
  if (
    tableExists(db, "continuation_records") &&
    db
      .prepare(
        "SELECT 1 FROM continuation_records WHERE terminal_notice_pending = 'rollback-election-conflict' LIMIT 1",
      )
      .get() !== undefined
  ) {
    refuse(pathname, version, "a continuation record still owes a retired notice");
  }
}

type AgentOriginMarks = { authority: boolean; lineage: LineagePresence; reports: LineagePresence };

function readAgentOriginMarks(db: DatabaseSync): AgentOriginMarks {
  return {
    authority: tableExists(db, RECIPIENT_AUTHORITY_TABLE),
    lineage: summarizePresence([
      ...AGENT_CONTINUATION_LINEAGE_TABLES.map((table) => tableExists(db, table)),
      tableHasColumn(db, "session_nodes", "owner_lineage_id"),
    ]),
    reports: summarizePresence(TRANSCRIPT_REPORT_RUN_TABLES.map((table) => tableExists(db, table))),
  };
}

function isSeatAgentShape(marks: AgentOriginMarks): boolean {
  return marks.authority && marks.lineage === "all" && marks.reports === "none";
}

export function assertSeatAgentOrigin(db: DatabaseSync, pathname: string, version: number): void {
  if (version >= AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION || version === 0) {
    return;
  }
  const marks = readAgentOriginMarks(db);
  if (version === SEAT_AGENT_VERSION && isSeatAgentShape(marks)) {
    return;
  }
  if (marks.lineage !== "none") {
    refuse(pathname, version, "holds continuation lineage tables that version never had");
  }
  const reportsExpected = version >= AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION ? "all" : "none";
  if (marks.reports !== reportsExpected) {
    refuse(pathname, version, "its transcript report tables do not fit that version");
  }
  if (version >= AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION && !marks.authority) {
    refuse(pathname, version, "has no recipient authority table");
  }
  const authorityAllowed =
    version >= AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION ||
    version === SEAT_AGENT_VERSION - 1 ||
    (version === AGENT_TOOL_USAGE_SCHEMA_VERSION && !tableExists(db, "agent_tool_usage"));
  if (marks.authority && !authorityAllowed) {
    refuse(pathname, version, "holds a recipient authority table that version never had");
  }
}

/** The upstream version whose steps a store still needs: a seat's 50 never ran upstream's 50. */
export function readAgentOriginVersion(db: DatabaseSync, version: number): number {
  return version === SEAT_AGENT_VERSION && isSeatAgentShape(readAgentOriginMarks(db))
    ? AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION - 1
    : version;
}

export function getAgentOriginSchema(db: DatabaseSync, version: number): string {
  return getOpenClawAgentMigrationSchema(readAgentOriginVersion(db, version));
}

function assertAgentVersionMarks(db: DatabaseSync, pathname: string, version: number): void {
  if (!tableHasColumn(db, "schema_meta", "min_reader")) {
    return;
  }
  const meta = db
    .prepare("SELECT schema_version, min_reader FROM schema_meta WHERE meta_key = 'primary'")
    .get();
  if (meta && (meta.schema_version !== version || Number(meta.min_reader ?? 0) > version)) {
    refuse(pathname, version, "its other version marks say something else");
  }
}

function assertAgentOriginAt(pathname: string, readLocation = pathname): void {
  const db = openNodeSqliteDatabase(readLocation, { readOnly: true });
  try {
    const version = readSqliteUserVersion(db);
    assertAgentVersionMarks(db, pathname, version);
    assertSeatAgentOrigin(db, pathname, version);
  } finally {
    db.close();
  }
}

/** Guards every route that upgrades the shared database, a Gateway start without Doctor included. */
export function assertSeatOriginsBeforeStateUpgrade(db: DatabaseSync, version: number): void {
  if (version === 0 || version >= OPENCLAW_STATE_SCHEMA_VERSION) {
    return;
  }
  const statePath = db.location();
  assertSeatStateOrigin(db, statePath ?? "shared state", version);
  if (statePath === null || !tableExists(db, "agent_databases")) {
    return;
  }
  for (const { path } of readAgentDatabasePreflightTargets(db, statePath)) {
    if (isPresent(path)) {
      assertAgentOriginAt(path);
    }
  }
}

/**
 * Checks every database a Doctor run can reach before it writes to any of them. A crashed store is
 * read through the location the resolver gives, so the check leaves its files alone.
 */
export async function assertSeatOrigins(
  statePath: string,
  agentPaths: Iterable<string>,
  resolveReadLocation: (pathname: string) => Promise<string>,
): Promise<void> {
  if (isPresent(statePath)) {
    const db = openNodeSqliteDatabase(await resolveReadLocation(statePath), { readOnly: true });
    try {
      assertSeatStateOrigin(db, statePath, readSqliteUserVersion(db));
    } finally {
      db.close();
    }
  }
  for (const pathname of new Set(agentPaths)) {
    if (pathname !== statePath && isPresent(pathname)) {
      assertAgentOriginAt(pathname, await resolveReadLocation(pathname));
    }
  }
}
