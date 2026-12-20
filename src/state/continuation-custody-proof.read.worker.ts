import fs from "node:fs";
import path from "node:path";
import { readAgentStoreLocationsFromConfig } from "../config/agent-store-source.js";
import { getDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { readEngineAnchorIdentity } from "../infra/database-engine/physical-store-inspection.js";
import { PostgresSyncConnection } from "../infra/postgres-sync/connection.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { openSqliteReadOnlyDatabase } from "../infra/sqlite-snapshot-source.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import {
  readAgentContinuationCustodyProof,
  readStateContinuationCustodyProof,
} from "./continuation-custody-proof.js";
import { AGENT_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION } from "./openclaw-schema-versions.js";
import type { WorkerOperationHandlers } from "./worker-operation-registry.js";

function existingRelations(db: EngineConnection): Set<string> {
  const rows = isPostgresSqlConnection(db)
    ? db
        .prepare(
          `SELECT relname AS name FROM pg_catalog.pg_class
           WHERE relnamespace = current_schema()::regnamespace AND relkind IN ('r', 'p')`,
        )
        .all()
    : db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all();
  return new Set(rows.flatMap((row) => (typeof row.name === "string" ? [row.name] : [])));
}

function postgresAgentVersion(db: EngineConnection): number {
  const rows = db.prepare(`SELECT store, version FROM openclaw_schema_meta`).all();
  const row = rows.find((entry) => entry.store === "agent");
  if (rows.length !== 1 || !row) {
    throw new Error("PostgreSQL agent store metadata is missing or ambiguous");
  }
  return Number(row.version);
}

function rosterAgents(db: EngineConnection, hasRegistry: boolean, stateRoot: string) {
  const byLocation = new Map<string, string>();
  const add = (agentId: string, location: string) => {
    const resolved = path.resolve(location);
    if (!byLocation.has(resolved) && fs.existsSync(resolved)) {
      byLocation.set(resolved, agentId);
    }
  };
  const agentsDir = path.join(stateRoot, "agents");
  if (fs.existsSync(agentsDir)) {
    for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        add(entry.name, path.join(agentsDir, entry.name, "agent", "openclaw-agent.sqlite"));
      }
    }
  }
  if (hasRegistry) {
    for (const row of db.prepare(`SELECT agent_id, path FROM agent_databases`).all()) {
      const agentId = String(row.agent_id);
      const stored = typeof row.path === "string" && row.path ? row.path : undefined;
      add(
        agentId,
        stored
          ? path.isAbsolute(stored)
            ? stored
            : path.resolve(stateRoot, stored)
          : path.join(agentsDir, agentId, "agent", "openclaw-agent.sqlite"),
      );
    }
  }
  for (const configured of readAgentStoreLocationsFromConfig(process.env, stateRoot)) {
    add(
      configured.agentId ?? (path.basename(path.dirname(path.dirname(configured.path))) || "main"),
      configured.path,
    );
  }
  return [...byLocation]
    .map(([location, agentId]) => ({ agentId, location }))
    .toSorted((left, right) => left.location.localeCompare(right.location));
}

export const continuationCustodyProofReadOperations = {
  "continuationCustodyProof.readRoster": (input: { stateRoot: string }, db: EngineConnection) =>
    runSqliteReadSnapshotSync(db, () => {
      const existing = existingRelations(db);
      return {
        type: "continuationCustodyProof.readRoster" as const,
        proof: readStateContinuationCustodyProof(db, existing, true),
        agents: rosterAgents(db, existing.has("agent_databases"), input.stateRoot),
      };
    }),
  "continuationCustodyProof.readPostgresAgentStore": (input: {
    anchorPath: string;
    storeId?: string;
    namespace?: string;
  }) => {
    const connection = getDatabaseEngineSelection()?.postgres?.connection;
    if (!connection) {
      throw new Error("PostgreSQL connection required to prove this store");
    }
    using anchor = openSqliteReadOnlyDatabase(input.anchorPath, { readOnly: true });
    const identity = readEngineAnchorIdentity(anchor, input.anchorPath);
    if (
      identity.engine !== "postgres" ||
      (input.storeId !== undefined && identity.storeId !== input.storeId) ||
      (input.namespace !== undefined && identity.namespace !== input.namespace)
    ) {
      throw new Error("PostgreSQL anchor changed before the custody proof");
    }
    const pg = new PostgresSyncConnection(
      connection,
      identity.namespace,
      anchor,
      identity.storeId,
      {
        readOnly: true,
      },
    );
    try {
      return runSqliteReadSnapshotSync(pg, () => {
        const meta = pg.prepare(`SELECT store, store_id FROM openclaw_schema_meta`).all();
        if (
          meta.length !== 1 ||
          meta[0]?.store !== "agent" ||
          meta[0]?.store_id !== identity.storeId
        ) {
          throw new Error("PostgreSQL anchor does not match its store metadata");
        }
        return {
          type: "continuationCustodyProof.readPostgresAgentStore" as const,
          read: readAgentContinuationCustodyProof(
            pg,
            existingRelations(pg),
            postgresAgentVersion(pg) >= AGENT_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION,
          ),
        };
      });
    } finally {
      pg.close();
    }
  },
} satisfies WorkerOperationHandlers<EngineConnection>;
