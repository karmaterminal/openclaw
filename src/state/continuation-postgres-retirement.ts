import type { EngineConnection } from "../infra/database-engine/contract.js";
import { POSTGRES_LOCK_TIMEOUT_MS } from "../infra/database-engine/policy.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { StartupMaintenanceRequiredError } from "../infra/startup-maintenance-required.js";
import {
  AGENT_CONTINUATION_POSTGRES_RETIRED_RELATIONS,
  STATE_CONTINUATION_POSTGRES_RETIRED_RELATIONS,
} from "./continuation-postgres-retired-relations.js";

type RetirementFamily = "agent" | "state";
type RetirementCause = "rows" | "lock_not_granted" | "deadlock" | "isolation" | "schema_changed";

const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

export function continuationRetainedSqliteTableRefusal(table: string): string | undefined {
  return [
    ...AGENT_CONTINUATION_POSTGRES_RETIRED_RELATIONS,
    ...STATE_CONTINUATION_POSTGRES_RETIRED_RELATIONS,
  ].some((name) => name === table)
    ? `This store holds continuation records in ${table}, and continuation requires SQLite for now. Keep this family on SQLite.`
    : undefined;
}

export function continuationRetirementPostgresSql(relations: readonly string[]): string {
  return `DROP TABLE IF EXISTS ${relations.map(quote).join(", ")};`;
}

function sqlState(error: unknown): string | undefined {
  for (let current = error; current instanceof Error; current = current.cause) {
    const code = (current as Error & { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
      return code;
    }
  }
  return undefined;
}

function refusal(
  family: RetirementFamily,
  version: number,
  cause: RetirementCause,
  detail: string,
  error?: unknown,
): StartupMaintenanceRequiredError {
  const stop =
    "Stop every other OpenClaw process that uses this PostgreSQL installation (older builds included), then restart.";
  const guidance =
    cause === "rows"
      ? undefined
      : cause === "isolation"
        ? "Use an OpenClaw build whose PostgreSQL migrations run READ COMMITTED."
        : cause === "schema_changed"
          ? "Restore the matching PostgreSQL schema and anchor, then restart."
          : stop;
  return new StartupMaintenanceRequiredError(
    "continuation-open-work",
    `PostgreSQL ${family} schema ${version} refused (${cause}): ${detail}. Continuation requires SQLite for now; nothing was changed.`,
    { cause: error, guidance },
  );
}

/**
 * Refuses the PostgreSQL continuation retirement step unless every retired relation is empty.
 * Runs inside the migration's READ COMMITTED transaction, before the step's DDL: the whole set is
 * locked ACCESS EXCLUSIVE in order and held to commit, then checked, so the check sees every writer
 * that committed before the locks were granted.
 */
export function refuseContinuationRetirementUnlessEmpty(
  db: EngineConnection,
  params: {
    family: RetirementFamily;
    version: number;
    relations: readonly string[];
    sourceTables: ReadonlySet<string>;
  },
): void {
  if (!isPostgresSqlConnection(db)) {
    throw new Error("Continuation retirement runs only on PostgreSQL stores");
  }
  const { family, version } = params;
  // sqlite-allow-raw: The retirement step reads its own transaction's isolation before any lock.
  const isolation = db.prepare("SELECT current_setting('transaction_isolation') AS level").get();
  if (isolation?.level !== "read committed") {
    throw refusal(family, version, "isolation", `the migration runs ${String(isolation?.level)}`);
  }
  // sqlite-allow-raw: The retirement step qualifies its locks and checks with the store namespace.
  const namespace = String(db.prepare("SELECT current_schema() AS namespace").get()?.namespace);
  const present = params.relations.filter((relation) => params.sourceTables.has(relation));
  for (const relation of present) {
    try {
      // sqlite-allow-raw: Writer-excluding lock on the complete retired set, held to commit.
      db.exec(`LOCK TABLE ${quote(namespace)}.${quote(relation)} IN ACCESS EXCLUSIVE MODE`);
    } catch (error) {
      const state = sqlState(error);
      if (state === "55P03") {
        throw refusal(
          family,
          version,
          "lock_not_granted",
          `another connection holds ${relation} on this PostgreSQL installation (lock not granted within ${POSTGRES_LOCK_TIMEOUT_MS / 1000} s)`,
          error,
        );
      }
      if (state === "40P01") {
        throw refusal(family, version, "deadlock", `a deadlock on ${relation}`, error);
      }
      if (state === "42P01") {
        throw refusal(family, version, "schema_changed", `${relation} vanished`, error);
      }
      throw error;
    }
  }
  const populated: string[] = [];
  for (const relation of present) {
    const table = `${quote(namespace)}.${quote(relation)}`;
    // sqlite-allow-raw: Emptiness check under the retired set's locks; it reads no row content.
    if (db.prepare(`SELECT 1 AS present FROM ${table} LIMIT 1`).get()) {
      // sqlite-allow-raw: The refusal names counts only.
      const counted = db.prepare(`SELECT count(*) AS rows FROM ${table}`).get();
      populated.push(`${relation} (${String(counted?.rows)})`);
    }
  }
  if (populated.length) {
    throw refusal(
      family,
      version,
      "rows",
      `the store holds continuation records in ${populated.join(", ")}`,
    );
  }
}
