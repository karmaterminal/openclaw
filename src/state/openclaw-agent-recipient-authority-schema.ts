import type { DatabaseSync } from "node:sqlite";
import { SqliteSchemaMismatchError } from "../infra/sqlite-schema-issues.js";
import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import {
  AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
  AGENT_TOOL_USAGE_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";

export { AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION } from "./openclaw-schema-versions.js";

// Continuation (karmaterminal): durable session-key recipient-authority generations sit on top of
// upstream's agent schema 48. Each version check keeps upstream's own historical schema; the
// authority step runs after upstream's steps in the same migration transaction.
export const RECIPIENT_AUTHORITY_TABLE = "session_recipient_authority";

export function sessionRecipientAuthoritySchemaSql(schema: string): string {
  return extractSqliteTableSchema(schema, "session_recipient_authority");
}

export function resolveAgentSchema42Lineage(
  db: DatabaseSync,
  pathname: string,
  version: number,
  schemaSql: string,
): "fork-42" | "upstream-42" | "other" {
  if (version !== AGENT_TOOL_USAGE_SCHEMA_VERSION) {
    return "other";
  }
  const rows = db
    .prepare(
      "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name IN ('agent_tool_usage', 'session_recipient_authority')",
    )
    .all() as Array<{ name: string; sql: string | null }>;
  const hasToolUsage = rows.some((row) => row.name === "agent_tool_usage");
  const authorityRow = rows.find((row) => row.name === RECIPIENT_AUTHORITY_TABLE);
  const hasRecipientAuthority = authorityRow !== undefined;
  if (hasToolUsage === hasRecipientAuthority) {
    throw new SqliteSchemaMismatchError(
      `OpenClaw agent database ${pathname} has an ambiguous schema 42 (expected exactly one of agent_tool_usage or ${RECIPIENT_AUTHORITY_TABLE}); preserve the database and inspect its writer lineage before upgrading.`,
    );
  }
  if (hasRecipientAuthority) {
    const expectedAuthoritySql = sessionRecipientAuthoritySchemaSql(schemaSql)
      .trim()
      .replace("CREATE TABLE IF NOT EXISTS", "CREATE TABLE")
      .replace(/;$/u, "");
    if (authorityRow.sql !== expectedAuthoritySql) {
      throw new SqliteSchemaMismatchError(
        `OpenClaw agent database ${pathname} has a noncanonical fork-42 recipient-authority table; preserve it before upgrading.`,
      );
    }
    const extraAuthorityObjects = db
      .prepare(
        "SELECT type, name FROM sqlite_schema WHERE tbl_name = ? AND type != 'table' AND name NOT LIKE 'sqlite_autoindex_%'",
      )
      .all(RECIPIENT_AUTHORITY_TABLE) as Array<{ type: string; name: string }>;
    if (extraAuthorityObjects.length > 0) {
      throw new SqliteSchemaMismatchError(
        `OpenClaw agent database ${pathname} has a noncanonical fork-42 recipient-authority table (unexpected ${extraAuthorityObjects.map((o) => `${o.type} ${o.name}`).join(", ")}); preserve it before upgrading.`,
      );
    }
    return "fork-42";
  }
  return "upstream-42";
}

/** A crossing of the authority step leaves its table out of the historical step DDL. */
export function planRecipientAuthorityStep(
  crossesVersion: (version: number) => boolean,
  schemaSql: string,
): { required: boolean; stepSchemaSql: string } {
  const required = crossesVersion(AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION);
  return {
    required,
    stepSchemaSql: required ? withoutSessionRecipientAuthoritySchema(schemaSql) : schemaSql,
  };
}

/**
 * Historical admission must validate only the tables its schema version supported. The table
 * leaves with its comment and trailing blank line, so each historical schema is upstream's text.
 */
export function withoutSessionRecipientAuthoritySchema(schema: string): string {
  if (!schema.includes("CREATE TABLE IF NOT EXISTS session_recipient_authority (")) {
    return schema;
  }
  const table = sessionRecipientAuthoritySchemaSql(schema);
  const before = schema.slice(0, schema.indexOf(table));
  const comment = /(?:^|\n)((?:--[^\n]*\n)*)$/u.exec(before)?.[1] ?? "";
  const end = before.length + table.length;
  return (
    before.slice(0, before.length - comment.length) +
    schema.slice(schema.startsWith("\n\n", end) ? end + 2 : end)
  );
}

const POSTGRES_AUTHORITY_TABLE_RE = /CREATE TABLE "session_recipient_authority" \([\s\S]*?\n\);\n/;

/** The generated PostgreSQL DDL for the authority table (one statement, no indexes). */
export function sessionRecipientAuthorityPostgresSql(postgres: string): string {
  const statement = POSTGRES_AUTHORITY_TABLE_RE.exec(postgres)?.[0];
  if (!statement) {
    throw new Error("Generated PostgreSQL agent schema lacks session_recipient_authority");
  }
  return statement;
}

/**
 * PostgreSQL schemas before the authority step. The statement's blank-line separator leaves with
 * it, so each historical schema is upstream's exact text.
 */
export function withoutSessionRecipientAuthorityPostgresSchema(postgres: string): string {
  return postgres.replace(`${sessionRecipientAuthorityPostgresSql(postgres)}\n`, "");
}
