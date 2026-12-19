import { parentPort, workerData } from "node:worker_threads";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import {
  installDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { openEngineStore, readEngineAnchor } from "../infra/database-engine/open.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { isPostgresSqlConnection, type PostgresSqlConnection } from "../infra/sql-connection.js";
import {
  installSqliteDatabaseAdmissions,
  type SqliteDatabaseAdmissions,
} from "../infra/sqlite-database-admission.js";
import { admitSqliteSchema } from "../infra/sqlite-schema-facts.js";
import { findStartupMaintenanceRequiredError } from "../infra/startup-maintenance-required.js";
import type {
  ContinuationRetirementOpenInput,
  ContinuationRetirementOpenResult,
} from "./continuation-postgres-retirement-runtime.test-support.js";
import { refuseContinuationRetirementUnlessEmpty } from "./continuation-postgres-retirement.js";
import { retiredRelations } from "./continuation-postgres-retirement.test-support.js";
import { agentEngineSchema, openAgentEngineStore } from "./openclaw-agent-db-engine.js";
import { runWithAgentDatabaseMaintenanceAuthority } from "./openclaw-agent-db-lease.js";
import {
  AGENT_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION,
  STATE_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { stateEngineSchema } from "./openclaw-state-db-engine.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";

const input: ContinuationRetirementOpenInput & { admissions: SqliteDatabaseAdmissions } =
  workerData;
const selection = {
  effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
  postgres: { connection: input.connection, schemaPrefix: input.schemaPrefix },
};
// Doctor holds this lease in production; the open behind it is the production schema owner.
const authority = {
  signal: new AbortController().signal,
  assertCurrent() {},
  assertOwned() {},
  assertOwnedInTransaction() {},
};

const storeVersion = (db: PostgresSqlConnection) =>
  Number(db.prepare("SELECT version FROM openclaw_schema_meta").get()?.version);

function openEngine(): number {
  const schema = input.family === "agent" ? agentEngineSchema : stateEngineSchema;
  const version =
    input.family === "agent"
      ? AGENT_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION
      : STATE_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION;
  return withEngineStoreAdmission(() => {
    using anchor = openNodeSqliteDatabase(input.path);
    const db = openEngineStore({
      anchor,
      schema,
      input: selection.postgres,
      existingOnly: true,
      prepareAnchor() {},
      openSqlite() {
        throw new Error("Unexpected SQLite bootstrap");
      },
      inspectSqlite() {
        admitSqliteSchema(anchor);
        return { hasExistingData: false, hasEngineAnchor: Boolean(readEngineAnchor(anchor)) };
      },
      beforeMigrate: (database, fromVersion, sourceTables) => {
        if (fromVersion === version - 1) {
          refuseContinuationRetirementUnlessEmpty(database, {
            family: input.family,
            version,
            relations: retiredRelations[input.family],
            sourceTables,
          });
        }
      },
    });
    try {
      if (!isPostgresSqlConnection(db)) {
        throw new Error("Expected PostgreSQL");
      }
      return storeVersion(db);
    } finally {
      db.close();
    }
  });
}

async function open(): Promise<number> {
  if (input.mode === "engine") {
    return openEngine();
  }
  if (input.family === "agent") {
    return await runWithAgentDatabaseMaintenanceAuthority(authority, input.path, async () =>
      withDatabaseEngineSelection(selection, () =>
        withEngineStoreAdmission(() => {
          using anchor = openNodeSqliteDatabase(input.path);
          const db = openAgentEngineStore(anchor, "main", input.path, true);
          try {
            if (!isPostgresSqlConnection(db)) {
              throw new Error("Expected the PostgreSQL agent owner");
            }
            return storeVersion(db);
          } finally {
            db.close();
          }
        }),
      ),
    );
  }
  installDatabaseEngineSelection(selection);
  return withEngineStoreAdmission(() => {
    const { db } = openOpenClawStateDatabase({
      path: input.path,
      env: { ...process.env, OPENCLAW_STATE_DIR: input.stateDir },
    });
    if (!isPostgresSqlConnection(db)) {
      throw new Error("Expected the PostgreSQL state owner");
    }
    return storeVersion(db);
  });
}

installSqliteDatabaseAdmissions(input.admissions);
let result: ContinuationRetirementOpenResult;
try {
  result = { ok: true, version: await open() };
} catch (error) {
  const refusal = findStartupMaintenanceRequiredError(error);
  const failure = refusal ?? (error instanceof Error ? error : new Error(String(error)));
  result = {
    ok: false,
    name: failure.name,
    message: failure.message,
    kind: refusal?.kind,
    guidance: refusal?.guidance,
    code: (failure as Error & { code?: unknown }).code,
    stack: failure.stack,
  };
}
const port = parentPort!;
port.postMessage(result);
