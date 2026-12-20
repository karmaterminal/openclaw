import type { Client } from "pg";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import type { StoreSchema } from "../infra/database-engine/contract.js";
import { openPostgresEngineTestStore } from "../infra/database-engine/engine-store.test-support.js";
import {
  postgresCatalogQuery,
  readPostgresCatalog,
} from "../infra/database-engine/postgres-catalog.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { PostgresSyncConnection } from "../infra/postgres-sync/connection.js";
import {
  AGENT_CONTINUATION_POSTGRES_RETIRED_RELATIONS,
  STATE_CONTINUATION_POSTGRES_RETIRED_RELATIONS,
} from "./continuation-postgres-retired-relations.js";
import { agentEngineSchema } from "./openclaw-agent-db-engine.js";
import {
  AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { stateEngineSchema } from "./openclaw-state-db-engine.js";

export type RetirementFamily = "agent" | "state";

export const retiredRelations = {
  agent: AGENT_CONTINUATION_POSTGRES_RETIRED_RELATIONS,
  state: STATE_CONTINUATION_POSTGRES_RETIRED_RELATIONS,
} as const;

const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

// Terminal values: a retired row is history unless a test asks for open work.
const ROW_VALUES: Record<string, Record<string, unknown>> = {
  agent_delivery_adoptions: { dispatch_state: "sent_completed" },
  agent_effect_operations: {
    effect_kind: "tool",
    in_flight_active: 0,
    effect_outcome: "confirmed_succeeded",
  },
  agent_effect_risk_decisions: { decision: "abandoned" },
  agent_interrupted_obligation_dimensions: { dimension: "tool" },
  agent_interrupted_obligations: {
    last_proven_stage: "run_terminal_recorded",
    disposition: "resolved_by_owner",
  },
  agent_pending_blocked_actions: { effect_kind: "tool" },
  agent_turn_effect_inventory: { next_invocation_seq: 1, has_ended_unknown: 0, sealed: 1 },
  session_transition_journal: { kind: "reset", status: "committed" },
  session_owner_transition_intents: { kind: "reset" },
  session_owner_lineage_edges: { kind: "reset" },
  continuation_records: {
    kind: "work",
    revision: 0,
    status: "succeeded",
    ended_at: 1,
    terminal_notice_pending: null,
    attachment_id: null,
    chain_id: null,
  },
  continuation_fold_cohorts: { amount: 1, origin: "event", state: "paid", payer: "payer" },
  continuation_fold_cohort_members: { record_revision: 0 },
  continuation_fold_cohort_targets: { amount_unknown: 0 },
};

/** One valid row for a retired relation. Text keys are named by column, so rows that share a
 * seed reference each other across the set's foreign keys. */
export async function retiredRowInsert(
  client: Client,
  namespace: string,
  relation: string,
  seed = "1",
  values: Record<string, unknown> = {},
): Promise<{ text: string; values: unknown[] }> {
  const columns = (
    await client.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
      [namespace, relation],
    )
  ).rows;
  if (!columns.length) {
    throw new Error(`Missing retired relation ${relation}`);
  }
  const fixed = { ...ROW_VALUES[relation], ...values };
  const names: string[] = [];
  const parameters: unknown[] = [];
  for (const column of columns) {
    let value: unknown;
    if (column.column_name in fixed) {
      value = fixed[column.column_name];
    } else if (column.is_nullable === "YES" || column.column_default !== null) {
      continue;
    } else if (column.data_type === "text") {
      value = `${column.column_name}:${seed}`;
    } else if (column.data_type === "bytea") {
      value = Buffer.from([1]);
    } else {
      value = 1;
    }
    names.push(quote(column.column_name));
    parameters.push(value);
  }
  return {
    text: `INSERT INTO ${quote(namespace)}.${quote(relation)} (${names.join(", ")})
       VALUES (${parameters.map((_, index) => `$${index + 1}`).join(", ")})`,
    values: parameters,
  };
}

/** Commits one row; foreign-key parents are skipped so exactly one relation is populated. */
export async function insertRetiredRow(
  client: Client,
  namespace: string,
  relation: string,
  seed = "1",
  values: Record<string, unknown> = {},
): Promise<void> {
  const insert = await retiredRowInsert(client, namespace, relation, seed, values);
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(insert);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/** Catalog, store metadata and a row digest per retired relation: the "rows intact" record. */
export async function retirementDigest(
  client: Client,
  namespace: string,
  family: RetirementFamily,
) {
  const catalog = readPostgresCatalog(
    (await client.query(postgresCatalogQuery(namespace, true))).rows[0].catalog,
  )
    .map((fact) => JSON.stringify(fact).replaceAll(namespace, "fixture_namespace"))
    .toSorted();
  const meta = (
    await client.query(`SELECT to_jsonb(m) AS meta FROM ${quote(namespace)}.openclaw_schema_meta m`)
  ).rows[0]?.meta;
  const primary = (
    await client.query(
      `SELECT schema_version FROM ${quote(namespace)}.schema_meta WHERE meta_key = 'primary'`,
    )
  ).rows[0]?.schema_version;
  const rows: Record<string, { count: number; digest: string } | null> = {};
  for (const relation of retiredRelations[family]) {
    const exists = (
      await client.query("SELECT to_regclass($1) IS NOT NULL AS present", [
        `${quote(namespace)}.${quote(relation)}`,
      ])
    ).rows[0].present;
    rows[relation] = exists
      ? (
          await client.query<{ count: number; digest: string }>(
            `SELECT count(*)::int AS count,
               md5(coalesce(string_agg(t::text, ',' ORDER BY t::text), '')) AS digest
             FROM ${quote(namespace)}.${quote(relation)} t`,
          )
        ).rows[0]!
      : null;
  }
  return { catalog, meta, primary, rows };
}

const lineageVersion = {
  agent: AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  state: STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION,
} as const;

function predecessor(
  family: RetirementFamily,
  firstUse: "absent" | "present",
  version: number,
): StoreSchema {
  const engine: StoreSchema = family === "agent" ? agentEngineSchema : stateEngineSchema;
  const from = engine.postgresMigrations!.find((step) => step.version === version + 1)!.fromSchema;
  return {
    ...engine,
    ...from,
    postgresFragments: from.postgresFragments?.map((fragment) =>
      firstUse === "present" &&
      fragment.tables.some((table) => retiredRelations.state.some((name) => name === table))
        ? Object.assign({}, fragment, { activation: "version-additive" as const })
        : fragment,
    ),
    postgresVectorDecoderVersion: from.postgresVectorDecoderVersion,
    postgresVectorSearchVersion: from.postgresVectorSearchVersion,
    postgresTextSearchVersion: from.postgresTextSearchVersion,
    version,
    minReader: version,
    postgresMigrations: [],
  };
}

/** Bootstraps and seals an earlier layout (default the pre-retirement agent v50 / state v43). */
export async function installPredecessorStore(params: {
  client: Client;
  family: RetirementFamily;
  anchorPath: string;
  connection: string;
  schemaPrefix: string;
  firstUse?: "absent" | "present";
  version?: number;
}): Promise<string> {
  const version = params.version ?? lineageVersion[params.family];
  const namespace = withEngineStoreAdmission(() => {
    using anchor = openNodeSqliteDatabase(params.anchorPath);
    const db = openPostgresEngineTestStore({
      anchor,
      schema: predecessor(params.family, params.firstUse ?? "present", version),
      input: { connection: params.connection, schemaPrefix: params.schemaPrefix },
    });
    try {
      if (!(db instanceof PostgresSyncConnection)) {
        throw new Error("Expected PostgreSQL");
      }
      return db.schema;
    } finally {
      db.close();
    }
  });
  const ns = quote(namespace);
  if (params.family === "agent") {
    await params.client.query(`
      INSERT INTO ${ns}.schema_meta VALUES ('primary', 'agent', ${version}, 'main', NULL, 1, 1);
      INSERT INTO ${ns}.session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);
      INSERT INTO ${ns}.memory_index_state (id, revision) VALUES (1, 0);`);
  } else {
    await params.client.query(`
      INSERT INTO ${ns}.schema_meta (meta_key, role, schema_version, agent_id, app_version, created_at, updated_at)
        VALUES ('primary', 'global', ${version}, NULL, 'fixture', 1, 1);
      INSERT INTO ${ns}.config_machine_state (state_key, value_json, updated_at_ms)
        VALUES ('state.schema.contentVersion', '${version}', 1);`);
  }
  return namespace;
}
