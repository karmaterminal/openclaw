import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, afterEach } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resetDatabaseEngineSelectionForTest } from "./context.test-support.js";
import { mixedAgentConnection } from "./mixed-agent.conformance.test-support.js";

/**
 * For tests that bring their own state directory and config file: each call returns the `database`
 * config of a new, empty database with the state and agent stores in PostgreSQL.
 */
export function usePostgresTestDatabases(): () => NonNullable<OpenClawConfig["database"]> {
  const prefixes: string[] = [];
  afterEach(() => resetDatabaseEngineSelectionForTest());
  afterAll(async () => {
    if (prefixes.length === 0) {
      return;
    }
    const client = new Client({ connectionString: mixedAgentConnection });
    await client.connect();
    try {
      for (const prefix of prefixes) {
        const schemas = await client.query<{ nspname: string }>(
          "SELECT nspname FROM pg_namespace WHERE left(nspname, $1) = $2",
          [prefix.length + 1, `${prefix}_`],
        );
        for (const { nspname } of schemas.rows) {
          await client.query(`DROP SCHEMA "${nspname.replaceAll('"', '""')}" CASCADE`);
        }
      }
    } finally {
      await client.end();
    }
  });
  return () => {
    const schemaPrefix = `own_config_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    prefixes.push(schemaPrefix);
    return {
      engine: "sqlite",
      families: { state: { engine: "postgres" }, agent: { engine: "postgres" } },
      postgres: { connection: mixedAgentConnection!, schemaPrefix },
    };
  };
}
