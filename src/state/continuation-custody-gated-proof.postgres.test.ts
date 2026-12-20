import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import pg from "pg";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import {
  installDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { resetDatabaseEngineSelectionForTest } from "../infra/database-engine/context.test-support.js";
import { readEngineAnchorIdentity } from "../infra/database-engine/physical-store-inspection.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { dropPostgresTestSchemas } from "../infra/postgres-sync/schema-cleanup.test-support.js";
import { peekSqliteDatabaseAdmissionRecordForPath } from "../infra/sqlite-database-admission.js";
import { invalidateSqliteDatabaseGuard } from "../infra/sqlite-database-guard.js";
import {
  admitContinuationCustodyRoot,
  closeContinuationCustodyAdmission,
  scheduleContinuationCustodyStoreLoad,
} from "./continuation-custody-admission.js";
import { acquireContinuationCustodyRootOwnerForTest } from "./continuation-custody-admission.test-support.js";
import { evaluateContinuationCustodyPresence } from "./continuation-custody-presence.js";
import { installContinuationEngineGate } from "./continuation-engine-gate.js";
import { openAgentEngineStore } from "./openclaw-agent-db-engine.js";
import { runWithAgentDatabaseMaintenanceAuthority } from "./openclaw-agent-db-lease.js";
import { resolveOpenClawAgentSqlitePath } from "./openclaw-agent-db.paths.js";
import { closeOpenClawStateDatabaseForTest } from "./openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";

const configured = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;
const prefix = `custody_proof_${process.pid}`;
const roots: string[] = [];
const releases: Array<() => void> = [];

afterEach(() => {
  closeContinuationCustodyAdmission();
  for (const release of releases.splice(0).toReversed()) {
    release();
  }
  closeOpenClawStateDatabaseForTest();
  installContinuationEngineGate({ effectiveEngines: resolveDatabaseFamilyEngines({}) });
  resetDatabaseEngineSelectionForTest();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

afterAll(async () => {
  if (connection) {
    const client = new pg.Client({ connectionString: connection });
    await client.connect();
    try {
      await dropPostgresTestSchemas(client, prefix);
    } finally {
      await client.end();
    }
  }
});

async function dropNamespace(namespace: string) {
  const client = new pg.Client({ connectionString: connection });
  await client.connect();
  try {
    await client.query(`DROP SCHEMA "${namespace.replaceAll('"', '""')}" CASCADE`);
  } finally {
    await client.end();
  }
}

/** SQLite state, PostgreSQL agents (design §16.5 row 2): one agent store created by its owner. */
async function postgresAgentRoot() {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "custody-pg-proof-"));
  roots.push(stateRoot);
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateRoot };
  const selection = {
    effectiveEngines: resolveDatabaseFamilyEngines({
      database: { families: { agent: { engine: "postgres" } } },
    }),
    postgres: { connection: connection!, schemaPrefix: prefix },
  };
  installDatabaseEngineSelection(selection);
  installContinuationEngineGate(selection);
  openOpenClawStateDatabase({ env });
  const anchorPath = resolveOpenClawAgentSqlitePath({ agentId: "a", env });
  fs.mkdirSync(path.dirname(anchorPath), { recursive: true });
  const authority = {
    signal: new AbortController().signal,
    assertCurrent() {},
    assertOwned() {},
    assertOwnedInTransaction() {},
  };
  await runWithAgentDatabaseMaintenanceAuthority(authority, anchorPath, async () =>
    withDatabaseEngineSelection(selection, () =>
      withEngineStoreAdmission(() => {
        using anchor = openNodeSqliteDatabase(anchorPath);
        openAgentEngineStore(anchor, "a", anchorPath, false).close();
      }),
    ),
  );
  using anchor = openNodeSqliteDatabase(anchorPath, { readOnly: true });
  const identity = readEngineAnchorIdentity(anchor, anchorPath);
  if (identity.engine !== "postgres") {
    throw new Error("expected a PostgreSQL agent anchor");
  }
  const owner = acquireContinuationCustodyRootOwnerForTest(env);
  if (owner) {
    releases.push(() => owner.release());
  }
  return { env, anchorPath, namespace: identity.namespace };
}

describe.skipIf(!connection)("gated proof on PostgreSQL agent stores (design §16.2)", () => {
  it("a v51 PostgreSQL agent store is proven absent from its catalog", async () => {
    const root = await postgresAgentRoot();
    const admission = await admitContinuationCustodyRoot({ env: root.env });
    expect(admission?.published).toBe(true);
    expect(admission?.unloaded).toEqual([]);
    expect(
      evaluateContinuationCustodyPresence({ agentId: "a", turnRunId: "turn-k", env: root.env }),
    ).toEqual({ verdict: "absent" });
  });

  it("N18: a PostgreSQL agent store unreadable after preparation stays not_loaded at startup, never empty", async () => {
    const root = await postgresAgentRoot();
    await dropNamespace(root.namespace);
    const admission = await admitContinuationCustodyRoot({ env: root.env });
    expect(admission?.unloaded).toEqual([root.anchorPath]);
    for (const turnRunId of ["turn-k", "turn-other"]) {
      expect(
        evaluateContinuationCustodyPresence({ agentId: "a", turnRunId, env: root.env }),
      ).toMatchObject({ verdict: "unknown", reason: "not_loaded", agentId: "a" });
    }
  });

  it("N18 (runtime): a failed re-read after a coverage change publishes nothing over the old fact", async () => {
    const root = await postgresAgentRoot();
    expect((await admitContinuationCustodyRoot({ env: root.env }))?.published).toBe(true);
    await dropNamespace(root.namespace);
    invalidateSqliteDatabaseGuard(
      peekSqliteDatabaseAdmissionRecordForPath(root.anchorPath)!,
      "connection-lost",
    );
    expect(await scheduleContinuationCustodyStoreLoad(root.anchorPath)).toBe(false);
    for (const turnRunId of ["turn-k", "turn-other"]) {
      expect(
        evaluateContinuationCustodyPresence({ agentId: "a", turnRunId, env: root.env }),
      ).toMatchObject({ verdict: "unknown", reason: "stale_epoch" });
    }
  });
});
