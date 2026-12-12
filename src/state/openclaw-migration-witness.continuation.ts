// Continuation's recipient authority in migration witnesses, split from
// openclaw-migration-witness.ts to keep that file under its line cap.
import {
  AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
  RECIPIENT_AUTHORITY_TABLE,
} from "./openclaw-agent-recipient-authority-schema.js";
import {
  AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION,
  AGENT_TOOL_USAGE_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-state-db-contract.js";

export const stateMigrationWitnessVersions = new Set([39, 40, 41, OPENCLAW_STATE_SCHEMA_VERSION]);

export const STATE_DERIVED_COLUMN_VERSIONS = new Map<string, ReadonlyMap<string, number>>([
  ["worker_environments", new Map([["provision_source_json", 40]])],
  ["operator_approvals", new Map([["requested_by_profile_id", 41]])],
  ["worker_session_placements", new Map([["confirmed_loss_recovery_json", 42]])],
]);

export const STATE_DERIVED_MIGRATION_COLUMNS = new Map<string, ReadonlySet<string>>(
  [...STATE_DERIVED_COLUMN_VERSIONS].map(([table, columns]) => [table, new Set(columns.keys())]),
);

export function stateTableCrossesDerivedColumn(table: string, originalVersion: number): boolean {
  if (table === "schema_meta") {
    return true;
  }
  const columns = STATE_DERIVED_COLUMN_VERSIONS.get(table);
  if (!columns) {
    return false;
  }
  for (const introducedAt of columns.values()) {
    if (originalVersion < introducedAt) {
      return true;
    }
  }
  return false;
}

export function isGlobalMigrationColumnRetained(
  table: string,
  column: string,
  originalVersion: number,
): boolean {
  if (table === "schema_meta") {
    return !["schema_version", "app_version", "updated_at"].includes(column);
  }
  const introducedAt = STATE_DERIVED_COLUMN_VERSIONS.get(table)?.get(column);
  return introducedAt === undefined || originalVersion >= introducedAt;
}

export const STATE_REPAIR_COMPLETION_MACHINE_KEYS = [
  "state.repair.acpReplayUtf8Accounting",
  "state.schema.contentVersion",
] as const;

/** Upstream's empty companion tables, then continuation's recipient-authority step (49). */
export function withAdditiveTables(
  upstream: readonly (readonly [string, number])[],
): Map<string, number> {
  return new Map([
    ...upstream,
    [RECIPIENT_AUTHORITY_TABLE, AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION],
  ]);
}

/**
 * An agent object the witness schema hash omits: an additive companion table at or past its step,
 * or recipient authority, which is compared by content (its continuation step adds the table).
 */
export function skipsAdditive(
  tables: ReadonlyMap<string, number>,
  object: { tbl_name: string },
  schemaVersion: number,
): boolean {
  const introducedAt = tables.get(object.tbl_name);
  return (
    object.tbl_name === RECIPIENT_AUTHORITY_TABLE ||
    (introducedAt !== undefined && schemaVersion >= introducedAt)
  );
}

export function isFork42AgentWitness(witness: {
  role: string;
  schemaVersion: number;
  tables: readonly { name: string }[];
}): boolean {
  if (witness.role !== "agent" || witness.schemaVersion !== AGENT_TOOL_USAGE_SCHEMA_VERSION) {
    return false;
  }
  const hasToolUsage = witness.tables.some((table) => table.name === "agent_tool_usage");
  const hasAuthority = witness.tables.some((table) => table.name === RECIPIENT_AUTHORITY_TABLE);
  if (hasToolUsage && hasAuthority) {
    throw new Error("Migration witness has an ambiguous schema 42");
  }
  return hasAuthority && !hasToolUsage;
}

export function effectiveAgentWitnessSchemaVersion(witness: {
  role: string;
  schemaVersion: number;
  tables: readonly { name: string }[];
}): number {
  return isFork42AgentWitness(witness)
    ? AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION
    : witness.schemaVersion;
}
