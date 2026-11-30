import { AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION } from "./openclaw-agent-active-event-facts-schema.js";
// Continuation's recipient authority in migration witnesses, split from
// openclaw-migration-witness.ts to keep that file under its line cap.
import {
  assertOpenClawAgentSchemaContains,
  readOpenClawAgentHistoricalSchema,
} from "./openclaw-agent-db-schema-helpers.js";
import {
  AGENT_RECIPIENT_AUTHORITY_FLEET42_SCHEMA_VERSION,
  AGENT_RECIPIENT_AUTHORITY_JUMP13_SCHEMA_VERSION,
  AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
  RECIPIENT_AUTHORITY_TABLE,
} from "./openclaw-agent-recipient-authority-schema.js";
import { agentSchemaVersions } from "./openclaw-migration-witness.schema.js";
import { AGENT_ARCHIVE_UNDO_SCHEMA_VERSION } from "./openclaw-schema-versions.js";

export { RECIPIENT_AUTHORITY_TABLE };

/**
 * Agent schemas a witness admits: upstream's 24..45 and continuation's authority step. Upstream's
 * set names its own current schema, which here is the authority step, so its 45 is added back.
 */
export const AGENT_WITNESS_SCHEMA_VERSIONS: ReadonlySet<number> = new Set([
  ...agentSchemaVersions,
  AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION,
  AGENT_ARCHIVE_UNDO_SCHEMA_VERSION,
  AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
]);

/**
 * Bridged witnesses hold the authority table under a marker upstream gave an additive step: jump
 * 13's 41 holds upstream's 40 without upstream's active event facts, and the cont-v7/v8 fleet's 42
 * holds upstream's 41 without upstream's tool usage. The schema owner admits only those marker
 * pairs besides upstream's own (openclaw-agent-fleet38-bridge.ts); the number alone never implies
 * which tables a witness holds.
 */
const BRIDGED_WITNESS_MISSING_TABLE: ReadonlyMap<number, string> = new Map([
  [AGENT_RECIPIENT_AUTHORITY_JUMP13_SCHEMA_VERSION, "session_transcript_active_event_facts"],
  [AGENT_RECIPIENT_AUTHORITY_FLEET42_SCHEMA_VERSION, "agent_tool_usage"],
]);

type WitnessShape = {
  role: string;
  schemaVersion: number;
  tables: readonly { name: string }[];
};

function bridgedWitnessMissingTable(witness: WitnessShape): string | undefined {
  const missing =
    witness.role === "agent" ? BRIDGED_WITNESS_MISSING_TABLE.get(witness.schemaVersion) : undefined;
  return missing !== undefined &&
    witness.tables.some((table) => table.name === RECIPIENT_AUTHORITY_TABLE) &&
    !witness.tables.some((table) => table.name === missing)
    ? missing
    : undefined;
}

/** Upstream's additive tables a witness holds at its version; a bridged witness lacks one. */
export function expectedAdditiveAgentTables(
  witness: WitnessShape,
  additive: ReadonlyMap<string, number>,
): string[] {
  const missing = bridgedWitnessMissingTable(witness);
  return [...additive]
    .filter(([table, version]) => witness.schemaVersion >= version && table !== missing)
    .map(([table]) => table);
}

/**
 * Asserts a witness database against its historical schema and returns whether that history
 * carries the legacy validation triggers. Schemas 25 and 26 have two histories: a fleet backup
 * carries recipient authority, and the fleet's 25 also the legacy triggers.
 */
export function assertAgentWitnessHistoricalSchema(
  database: Parameters<typeof assertOpenClawAgentSchemaContains>[0],
  schemaVersion: number,
): boolean {
  const history = readOpenClawAgentHistoricalSchema(database, "migration witness", schemaVersion);
  assertOpenClawAgentSchemaContains(database, "migration witness", history.schema);
  return history.legacyValidationTriggers;
}

/**
 * The authority step creates its table; a migration crossing it may leave the table empty. A
 * bridged witness also crosses the upstream step its marker names, whose additive table it gains
 * empty.
 */
export function omitAddedRecipientAuthority(
  currentTables: Map<string, { rowCount: number }>,
  crossing: boolean,
  original: WitnessShape,
): void {
  if (crossing && currentTables.get(RECIPIENT_AUTHORITY_TABLE)?.rowCount === 0) {
    currentTables.delete(RECIPIENT_AUTHORITY_TABLE);
  }
  const missing = crossing ? bridgedWitnessMissingTable(original) : undefined;
  if (missing !== undefined && currentTables.get(missing)?.rowCount === 0) {
    currentTables.delete(missing);
  }
}
