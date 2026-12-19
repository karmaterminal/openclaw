import fs from "node:fs";
import path from "node:path";
import type { Worker } from "node:worker_threads";
import { getEnvironmentData } from "node:worker_threads";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import { spawnConformanceWorker } from "../infra/database-engine/conformance.test-support.js";
import { openPostgresEngineTestStore } from "../infra/database-engine/engine-store.test-support.js";
import { POSTGRES_LOCK_TIMEOUT_MS } from "../infra/database-engine/policy.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { StartupMaintenanceRequiredError } from "../infra/startup-maintenance-required.js";
import {
  continuationRetirementOpenEntrypoint,
  type ContinuationRetirementOpenResult,
} from "./continuation-postgres-retirement-runtime.test-support.js";
import {
  insertRetiredRow,
  installPredecessorStore,
  retiredRelations,
  retiredRowInsert,
  retirementDigest,
  type RetirementFamily,
} from "./continuation-postgres-retirement.test-support.js";
import { agentEngineSchema } from "./openclaw-agent-db-engine.js";
import {
  AGENT_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION,
  STATE_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { stateEngineSchema } from "./openclaw-state-db-engine.js";

const configured = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;
const dirs = useAutoCleanupTempDirTracker(afterAll);
const retirementVersion = {
  agent: AGENT_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION,
  state: STATE_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION,
} as const;
const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

describe.skipIf(!connection)("PostgreSQL continuation retirement (S7, design v7b)", () => {
  const client = new Client({ connectionString: connection });
  const namespaces = new Set<string>();
  const strays = new Set<number>();
  beforeAll(() => client.connect());
  afterAll(async () => {
    for (const pid of strays) {
      await client.query("SELECT pg_terminate_backend($1)", [pid]);
    }
    for (const namespace of namespaces) {
      await client.query(`DROP SCHEMA IF EXISTS ${quote(namespace)} CASCADE`);
    }
    await client.end();
  });

  async function install(family: RetirementFamily, label: string) {
    const stateDir = dirs.make(`retirement-${label}-`);
    const anchorPath =
      family === "agent"
        ? path.join(stateDir, "agent.sqlite")
        : path.join(stateDir, "state", "openclaw.sqlite");
    fs.mkdirSync(path.dirname(anchorPath), { recursive: true });
    const namespace = await installPredecessorStore({
      client,
      family,
      anchorPath,
      connection: connection!,
      schemaPrefix: `retirement_${family}`,
    });
    namespaces.add(namespace);
    return { stateDir, anchorPath, namespace };
  }

  /** M: the build's real store open, on a worker, so the test thread stays free for W and O. */
  function open(
    family: RetirementFamily,
    store: { stateDir: string; anchorPath: string },
    mode: "product" | "engine" = "product",
  ): { result: Promise<ContinuationRetirementOpenResult>; worker: Worker } {
    const { anchor, worker } = spawnConformanceWorker(
      continuationRetirementOpenEntrypoint,
      store.anchorPath,
      {
        family,
        mode,
        path: store.anchorPath,
        stateDir: store.stateDir,
        connection: connection!,
        schemaPrefix: `retirement_${family}`,
      },
      undefined,
      { connection: connection! },
    );
    anchor.close();
    const result = new Promise<ContinuationRetirementOpenResult>((resolve, reject) => {
      worker.once("message", (message: ContinuationRetirementOpenResult) => {
        resolve(message);
        void worker.terminate();
      });
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`open worker exited ${code}`)));
    });
    return { result, worker };
  }

  /** O: the pid waiting for a lock that the holder's transaction holds on the relation. */
  async function waitForLockWait(namespace: string, relation: string, holder: number) {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const waiting = (
        await client.query<{ pid: number }>(
          `SELECT l.pid FROM pg_locks l
           WHERE NOT l.granted AND l.relation = to_regclass($1) AND $2 = ANY(pg_blocking_pids(l.pid))`,
          [`${quote(namespace)}.${quote(relation)}`, holder],
        )
      ).rows[0];
      if (waiting) {
        strays.add(waiting.pid);
        return waiting.pid;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`No open waited for ${relation} behind ${holder}`);
  }

  async function locksHeldOnSet(pid: number, namespace: string, family: RetirementFamily) {
    return (
      await client.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM pg_locks l
         JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE l.pid = $1 AND n.nspname = $2 AND c.relname = ANY($3)`,
        [pid, namespace, [...retiredRelations[family]]],
      )
    ).rows[0]!.count;
  }

  function expectRefusal(
    result: ContinuationRetirementOpenResult,
    family: RetirementFamily,
    cause: string,
    detail: RegExp,
  ) {
    expect(result).toMatchObject({
      ok: false,
      name: "StartupMaintenanceRequiredError",
      kind: "continuation-open-work",
    });
    if (!result.ok) {
      expect(result.message).toContain(
        `PostgreSQL ${family} schema ${retirementVersion[family]} refused (${cause})`,
      );
      expect(result.message).toMatch(detail);
    }
  }

  async function unchangedExcept(
    family: RetirementFamily,
    namespace: string,
    before: Awaited<ReturnType<typeof retirementDigest>>,
    populated?: string,
  ) {
    const after = await retirementDigest(client, namespace, family);
    expect(after.catalog).toEqual(before.catalog);
    expect(after.meta).toEqual(before.meta);
    expect(after.primary).toEqual(before.primary);
    for (const relation of retiredRelations[family]) {
      if (relation === populated) {
        expect(after.rows[relation]?.count, relation).toBe(1);
      } else {
        expect(after.rows[relation], relation).toEqual(before.rows[relation]);
      }
    }
  }

  it.each([
    ["agent", "session_transition_journal", "engine"],
    ["agent", "agent_delivery_adoptions", "engine"],
    ["state", "continuation_records", "engine"],
    ["agent", "session_transition_journal", "product"],
    ["agent", "agent_delivery_adoptions", "product"],
    ["state", "continuation_records", "product"],
  ] as const)(
    "N33: %s refuses a writer that committed while the open waited for %s's lock (%s open)",
    async (family, relation, mode) => {
      const store = await install(family, `n33-${relation}`);
      const before = await retirementDigest(client, store.namespace, family);
      const writer = new Client({ connectionString: connection });
      await writer.connect();
      try {
        const holder = Number((await writer.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
        await writer.query("BEGIN");
        await writer.query(await retiredRowInsert(client, store.namespace, relation, "writer"));
        const m = open(family, store, mode);
        const waiter = await waitForLockWait(store.namespace, relation, holder);
        await writer.query("COMMIT");
        const result = await m.result;
        expectRefusal(result, family, "rows", new RegExp(`${relation} \\(1\\)`));
        await unchangedExcept(family, store.namespace, before, relation);
        expect(await locksHeldOnSet(waiter, store.namespace, family)).toBe(0);
      } finally {
        await writer.end();
      }
    },
    120_000,
  );

  it.each([
    ["agent", "access-share"],
    ["agent", "insert"],
    ["state", "access-share"],
    ["state", "insert"],
  ] as const)(
    "N34: %s refuses with lock_not_granted when a holder keeps %s past the lock timeout",
    async (family, shape) => {
      const relation = family === "agent" ? "agent_delivery_adoptions" : "continuation_records";
      const store = await install(family, `n34-${shape}`);
      const before = await retirementDigest(client, store.namespace, family);
      const holder = new Client({ connectionString: connection });
      await holder.connect();
      try {
        const holderPid = Number(
          (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid,
        );
        await holder.query("BEGIN");
        await holder.query(
          shape === "insert"
            ? await retiredRowInsert(client, store.namespace, relation, "holder")
            : `SELECT 1 FROM ${quote(store.namespace)}.${quote(relation)} LIMIT 1`,
        );
        const started = Date.now();
        const m = open(family, store);
        const waiter = await waitForLockWait(store.namespace, relation, holderPid);
        const result = await Promise.race([
          m.result,
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error("the open was still waiting after the lock timeout")),
              POSTGRES_LOCK_TIMEOUT_MS + 30_000,
            ),
          ),
        ]);
        expect(Date.now() - started).toBeGreaterThanOrEqual(POSTGRES_LOCK_TIMEOUT_MS - 1_000);
        expectRefusal(result, family, "lock_not_granted", new RegExp(relation));
        if (!result.ok) {
          expect(result.guidance).toMatch(/Stop every other OpenClaw process/);
        }
        await unchangedExcept(family, store.namespace, before);
        expect(await locksHeldOnSet(waiter, store.namespace, family)).toBe(0);
        expect((await holder.query("SELECT 1 AS alive")).rows).toEqual([{ alive: 1 }]);
        await holder.query("COMMIT");
        if (shape === "insert") {
          expectRefusal(await open(family, store).result, family, "rows", /\(1\)/);
          await unchangedExcept(family, store.namespace, before, relation);
        }
      } finally {
        await holder.end();
      }
    },
    4 * POSTGRES_LOCK_TIMEOUT_MS,
  );

  it.each(
    (["product", "engine"] as const).flatMap((mode) => [
      ...retiredRelations.agent.map((relation) => ["agent", relation, mode] as const),
      ...retiredRelations.state.map((relation) => ["state", relation, mode] as const),
    ]),
  )(
    "N27: a %s store with one row in %s refuses before serving, rows intact (%s open)",
    async (family, relation, mode) => {
      const store = await install(family, `n27-${mode}-${relation}`);
      await insertRetiredRow(client, store.namespace, relation);
      const before = await retirementDigest(client, store.namespace, family);
      expectRefusal(
        await open(family, store, mode).result,
        family,
        "rows",
        new RegExp(`continuation records in ${relation} \\(1\\)\\.`),
      );
      await unchangedExcept(family, store.namespace, before);
    },
  );

  it.each(["agent", "state"] as const)(
    "N27/N20c/N28: an empty %s store drops the set, raises the floor, refuses older readers before DDL",
    async (family) => {
      const store = await install(family, "n27-empty");
      const result = await open(family, store, "engine").result;
      expect(result).toEqual({ ok: true, version: retirementVersion[family] });
      const after = await retirementDigest(client, store.namespace, family);
      for (const relation of retiredRelations[family]) {
        expect(after.rows[relation], relation).toBeNull();
      }
      expect(Number(after.meta.version)).toBe(retirementVersion[family]);
      expect(Number(after.meta.min_reader ?? after.meta.version)).toBe(retirementVersion[family]);
      expect(after.meta.ddl_hash).toEqual(expect.any(String));
      expect(Number(after.primary)).toBe(retirementVersion[family]);
      const relation = retiredRelations[family][0];
      await expect(
        client.query(`INSERT INTO ${quote(store.namespace)}.${quote(relation)} DEFAULT VALUES`),
      ).rejects.toMatchObject({ code: "42P01" });

      const log = `retirement_ddl_${family}`;
      await client.query(`
        CREATE SCHEMA IF NOT EXISTS ${log};
        CREATE TABLE IF NOT EXISTS ${log}.commands (tag text, namespace text);
        CREATE OR REPLACE FUNCTION ${log}.record() RETURNS event_trigger LANGUAGE plpgsql AS $record$
          BEGIN INSERT INTO ${log}.commands VALUES (tg_tag, current_schema()); END $record$;
        CREATE EVENT TRIGGER ${log}_watch ON ddl_command_start EXECUTE FUNCTION ${log}.record();`);
      try {
        const engine = family === "agent" ? agentEngineSchema : stateEngineSchema;
        const previous = engine.postgresMigrations!.find(
          (step) => step.version === retirementVersion[family],
        )!.fromSchema;
        let refusal: unknown;
        withEngineStoreAdmission(() => {
          using anchor = openNodeSqliteDatabase(store.anchorPath);
          try {
            openPostgresEngineTestStore({
              anchor,
              schema: {
                ...engine,
                ...previous,
                version: retirementVersion[family] - 1,
                postgresMigrations: [],
              },
              input: { connection: connection!, schemaPrefix: `retirement_${family}` },
            }).close();
          } catch (error) {
            refusal = error;
          }
        });
        expect(refusal).toBeInstanceOf(StartupMaintenanceRequiredError);
        expect(refusal).toMatchObject({ kind: "newer-schema" });
        expect((await client.query(`SELECT tag, namespace FROM ${log}.commands`)).rows).toEqual([]);
      } finally {
        await client.query(`DROP EVENT TRIGGER IF EXISTS ${log}_watch; DROP SCHEMA ${log} CASCADE`);
      }
    },
    120_000,
  );
});
