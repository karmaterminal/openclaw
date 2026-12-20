import fs from "node:fs";
import path from "node:path";
import { readAgentStoreLocationsFromConfig } from "../config/agent-store-source.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import type { SqliteReadOnlyOperationExecutionContext } from "../infra/sqlite-readonly-operation-types.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import {
  readAgentContinuationCustodyKeys,
  readAgentContinuationCustodyProof,
} from "./continuation-custody-proof.js";
import type {
  ContinuationCustodyReadOperations,
  ContinuationCustodyRosterRead,
} from "./continuation-custody-read.worker-contract.js";

type StoreRead = ContinuationCustodyReadOperations["continuationCustody.readStore"];
type RosterRead = ContinuationCustodyReadOperations["continuationCustody.readRoster"];

function readTables(db: ReturnType<typeof openNodeSqliteDatabase>): Set<string> {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table'
         AND name IN ('agent_delivery_adoptions', 'agent_turn_effect_inventory', 'agent_databases')`,
    )
    .all();
  return new Set(rows.flatMap((row) => (typeof row.name === "string" ? [row.name] : [])));
}

function readStore(pathname: string, proof: boolean): StoreRead["output"] {
  const db = openNodeSqliteDatabase(pathname, { readOnly: true });
  try {
    return runSqliteReadSnapshotSync(db, () => {
      if (!proof) {
        return readAgentContinuationCustodyKeys(db, readTables(db));
      }
      const relations = new Set(
        db
          .prepare(`SELECT name FROM sqlite_master WHERE type IN ('table', 'view')`)
          .all()
          .flatMap((row) => (typeof row.name === "string" ? [row.name] : [])),
      );
      return readAgentContinuationCustodyProof(db, relations, true);
    });
  } finally {
    db.close();
  }
}

function readRoster(pathname: string, stateRoot: string): ContinuationCustodyRosterRead {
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
  if (fs.existsSync(pathname)) {
    const db = openNodeSqliteDatabase(pathname, { readOnly: true });
    try {
      runSqliteReadSnapshotSync(db, () => {
        if (!readTables(db).has("agent_databases")) {
          return;
        }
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
      });
    } finally {
      db.close();
    }
  }
  for (const configured of readAgentStoreLocationsFromConfig(process.env, stateRoot)) {
    add(
      configured.agentId ?? (path.basename(path.dirname(path.dirname(configured.path))) || "main"),
      configured.path,
    );
  }
  return {
    agents: [...byLocation]
      .map(([location, agentId]) => ({ agentId, location }))
      .toSorted((left, right) => left.location.localeCompare(right.location)),
  };
}

export const continuationCustodyReadOperations = {
  "continuationCustody.readStore": (
    input: StoreRead["input"],
    context: SqliteReadOnlyOperationExecutionContext,
  ): StoreRead["output"] => {
    context.assertCurrent();
    const read = readStore(context.path, input.proof === true);
    context.assertCurrent();
    return read;
  },
  "continuationCustody.readRoster": (
    input: RosterRead["input"],
    context: SqliteReadOnlyOperationExecutionContext,
  ): RosterRead["output"] => {
    context.assertCurrent();
    const read = readRoster(context.path, input.stateRoot);
    context.assertCurrent();
    return read;
  },
};
