import type { DatabaseSync } from "node:sqlite";
import type { EngineConnection } from "../infra/sql-connection.js";
import { AGENT_CONTINUATION_LINEAGE_TABLES } from "./openclaw-agent-continuation-lineage-schema.js";
import { RECIPIENT_AUTHORITY_TABLE } from "./openclaw-agent-recipient-authority-schema.js";
import { TRANSCRIPT_REPORT_RUN_TABLES } from "./openclaw-agent-transcript-report-runs-schema.js";
import {
  AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
  AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { STATE_CONTINUATION_LINEAGE_TABLES } from "./openclaw-state-db-schema-continuation-lineage.js";
import { tableExists, tableHasColumn } from "./openclaw-state-db-schema-helpers.js";

function dropTables(db: EngineConnection, tables: readonly string[]): void {
  for (const table of tables.toReversed()) {
    db.exec(`DROP TABLE IF EXISTS ${table}`);
  }
}

function dropColumn(db: EngineConnection, table: string, column: string): void {
  if (tableExists(db, table) && tableHasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
}

/**
 * Continuation (karmaterminal): a fixture that stamps an old version on a current agent store must
 * also lose what later versions added. No real store holds both, so the seat bridge refuses one.
 */
export function removeLaterAgentTablesForFixture(db: DatabaseSync, version: number): void {
  if (version < AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION) {
    dropTables(db, AGENT_CONTINUATION_LINEAGE_TABLES);
    dropColumn(db, "session_nodes", "owner_lineage_id");
  }
  if (version < AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION) {
    dropTables(db, [RECIPIENT_AUTHORITY_TABLE]);
  }
  if (version < AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION) {
    dropTables(db, TRANSCRIPT_REPORT_RUN_TABLES);
  }
}

/** The same for a shared state store: upstream's 43 has no continuation lineage. */
export function removeStateLineageForFixture(db: EngineConnection): void {
  dropTables(db, STATE_CONTINUATION_LINEAGE_TABLES);
  dropColumn(db, "delivery_queue_entries", "owner_lineage_id");
  dropColumn(db, "subagent_runs", "owner_lineage_id");
  dropColumn(db, "continuation_records", "owner_lineage_id");
  dropColumn(db, "continuation_records", "obligation_state");
}
