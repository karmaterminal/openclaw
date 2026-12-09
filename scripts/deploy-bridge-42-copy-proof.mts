#!/usr/bin/env node
/** Inspect a seat's agent database only through sqlite3's read-only .backup into isolated state. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const [sourcePath, agentId] = process.argv.slice(2);
if (!sourcePath || !agentId || !/^[a-z0-9][a-z0-9_-]*$/u.test(agentId)) {
  console.error(
    "Usage: node --import ./scripts/tsx.mjs scripts/deploy-bridge-42-copy-proof.mts <agent-db-path> <agent-id>",
  );
  process.exit(2);
}

const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-deploy-bridge-42-"));
process.env.OPENCLAW_LOG_LEVEL = "error";
const env = { ...process.env, OPENCLAW_STATE_DIR: temporaryRoot, OPENCLAW_LOG_LEVEL: "error" };
try {
  const [
    { resolveOpenClawAgentSqlitePath },
    { openOpenClawStateDatabase, closeOpenClawStateDatabase },
    { withAgentDatabaseMaintenanceLease },
    { ensureOpenClawAgentDatabaseSchema },
    { loadSqliteVecExtension },
  ] = await Promise.all([
    import("../src/state/openclaw-agent-db.paths.js"),
    import("../src/state/openclaw-state-db.js"),
    import("../src/state/openclaw-agent-db-maintenance-lease.js"),
    import("../src/state/openclaw-agent-db-schema.js"),
    import("../src/infra/database-engine/sqlite-vec.js"),
  ]);
  openOpenClawStateDatabase({ env });
  closeOpenClawStateDatabase();
  const copyPath = resolveOpenClawAgentSqlitePath({ agentId, env });
  fs.mkdirSync(path.dirname(copyPath), { recursive: true });
  if (/\s/u.test(copyPath)) {
    throw new Error("Temporary backup path contains whitespace");
  }
  const backup = spawnSync("sqlite3", ["-readonly", sourcePath, `.backup ${copyPath}`], {
    encoding: "utf8",
  });
  if (backup.status !== 0) {
    throw new Error("sqlite3 read-only backup failed");
  }

  const loadVec = async (database: DatabaseSync) => {
    const result = await loadSqliteVecExtension({ db: database });
    if (!result.ok) {
      throw new Error(`sqlite-vec extension load failed: ${result.error}`);
    }
  };
  const inspect = async () => {
    using database = new DatabaseSync(copyPath, { readOnly: true, allowExtension: true });
    await loadVec(database);
    const metadataColumns = database.prepare("PRAGMA table_info(schema_meta)").all();
    const hasMinReader = metadataColumns.some((row) => row.name === "min_reader");
    const metadata = database
      .prepare(
        `SELECT schema_version${hasMinReader ? ", min_reader" : ""} FROM schema_meta WHERE meta_key = 'primary'`,
      )
      .get();
    const tables = database
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => {
        if (typeof row.name !== "string") {
          throw new Error("Invalid SQLite table name");
        }
        return row.name;
      });
    const virtualTables = database
      .prepare(
        "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%' ORDER BY name",
      )
      .all()
      .map((row) => {
        if (typeof row.name !== "string" || typeof row.sql !== "string") {
          throw new Error("Invalid SQLite virtual table catalog entry");
        }
        const virtualName = row.name;
        return {
          name: virtualName,
          sqlHash: createHash("sha256").update(row.sql).digest("hex"),
          shadowTables: database
            .prepare("PRAGMA table_list")
            .all()
            .flatMap((entry) =>
              entry.type === "shadow" &&
              typeof entry.name === "string" &&
              entry.name.startsWith(`${virtualName}_`)
                ? [entry.name]
                : [],
            )
            .toSorted((left, right) => left.localeCompare(right)),
        };
      });
    const rowCounts = Object.fromEntries(
      tables.map((table) => [
        table,
        database.prepare(`SELECT count(*) AS count FROM "${table.replaceAll('"', '""')}"`).get()
          ?.count,
      ]),
    );
    const catalogDigest = database
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name, tbl_name")
      .all()
      .map((row) => {
        if (
          typeof row.type !== "string" ||
          typeof row.name !== "string" ||
          typeof row.tbl_name !== "string" ||
          (row.sql !== null && typeof row.sql !== "string")
        ) {
          throw new Error("Invalid SQLite catalog entry");
        }
        return {
          type: row.type,
          name: row.name,
          tbl_name: row.tbl_name,
          sqlHash: row.sql === null ? null : createHash("sha256").update(row.sql).digest("hex"),
        };
      });
    return {
      versionMetadata: {
        userVersion: database.prepare("PRAGMA user_version").get()?.user_version,
        schemaVersion: metadata?.schema_version,
        minReader: metadata?.min_reader,
      },
      tables,
      virtualTables,
      rowCounts,
      catalogDigest,
      integrityCheck: database
        .prepare("PRAGMA integrity_check")
        .all()
        .map((row) => row.integrity_check),
    };
  };

  const before = await inspect();
  const reasons: string[] = [];
  if (before.integrityCheck.length !== 1 || before.integrityCheck[0] !== "ok") {
    reasons.push("pre-copy integrity_check did not return exactly ok");
  }
  if (
    before.versionMetadata.userVersion !== 42 ||
    before.versionMetadata.schemaVersion !== 42 ||
    !before.tables.includes("session_recipient_authority") ||
    before.tables.includes("agent_tool_usage")
  ) {
    reasons.push("copy is not the fork-42 authority signature");
  }
  if (reasons.length > 0) {
    throw new Error(reasons.join("; "));
  }
  const database = new DatabaseSync(copyPath, { allowExtension: true });
  try {
    await loadVec(database);
    await withAgentDatabaseMaintenanceLease({ env }, async () =>
      ensureOpenClawAgentDatabaseSchema(database, { agentId, env }),
    );
  } finally {
    database.close();
  }
  const after = await inspect();
  const current = new Map(
    after.catalogDigest.map((entry) => [`${entry.type}:${entry.name}`, entry]),
  );
  const catalogDropped = before.catalogDigest.filter(
    (entry) => !current.has(`${entry.type}:${entry.name}`),
  );
  const virtualOwnedNames = new Set(
    before.catalogDigest
      .filter((entry) =>
        before.virtualTables.some(
          (table) => entry.name === table.name || entry.name.startsWith(`${table.name}_`),
        ),
      )
      .map((entry) => entry.name),
  );
  const catalogChanged = before.catalogDigest.filter(
    (entry) =>
      (entry.type === "index" || entry.type === "trigger" || virtualOwnedNames.has(entry.name)) &&
      (current.get(`${entry.type}:${entry.name}`)?.sqlHash !== entry.sqlHash ||
        current.get(`${entry.type}:${entry.name}`)?.tbl_name !== entry.tbl_name),
  );
  if (after.integrityCheck.length !== 1 || after.integrityCheck[0] !== "ok") {
    reasons.push("post-migration integrity_check did not return exactly ok");
  }
  if (
    after.versionMetadata.userVersion !== 48 ||
    after.versionMetadata.schemaVersion !== 48 ||
    after.versionMetadata.minReader !== 48
  ) {
    reasons.push("post-migration version markers are not schema 48 / min_reader 48");
  }
  for (const [table, count] of Object.entries(before.rowCounts)) {
    if (after.rowCounts[table] !== count) {
      reasons.push(
        `row count changed for ${table}: ${String(count)} -> ${String(after.rowCounts[table])}`,
      );
    }
  }
  // Upstream's schema-42 tool-usage step adds a new, unseeded table to the fork's schema.
  const expectedNewTableCounts: Record<string, number> = { agent_tool_usage: 0 };
  for (const [table, count] of Object.entries(expectedNewTableCounts)) {
    if (after.rowCounts[table] !== count) {
      reasons.push(`expected new table ${table} to have ${count} rows`);
    }
  }
  for (const [table, count] of Object.entries(after.rowCounts)) {
    if (!(table in before.rowCounts) && expectedNewTableCounts[table] !== count) {
      reasons.push(`unexpected new table or seed count for ${table}: ${String(count)}`);
    }
  }
  if (catalogDropped.length > 0) {
    reasons.push(
      `catalog entries dropped: ${catalogDropped.map((entry) => entry.name).join(", ")}`,
    );
  }
  if (catalogChanged.length > 0) {
    reasons.push(
      `protected catalog SQL changed: ${catalogChanged.map((entry) => entry.name).join(", ")}`,
    );
  }
  for (const table of before.virtualTables) {
    const retained = after.virtualTables.find((entry) => entry.name === table.name);
    if (
      !retained ||
      retained.sqlHash !== table.sqlHash ||
      JSON.stringify(retained.shadowTables) !== JSON.stringify(table.shadowTables)
    ) {
      reasons.push(`virtual table or shadows changed: ${table.name}`);
    }
  }
  console.log(
    JSON.stringify(
      { before, after, catalogDropped, catalogChanged, expectedNewTableCounts },
      null,
      2,
    ),
  );
  if (reasons.length > 0) {
    throw new Error(reasons.join("; "));
  }
  console.log("VERDICT: PASS");
} catch (error) {
  console.error(`VERDICT: FAIL (${error instanceof Error ? error.message : String(error)})`);
  console.error("No seat database was opened for write.");
  process.exitCode = 1;
} finally {
  if (
    path.dirname(temporaryRoot) === os.tmpdir() &&
    path.basename(temporaryRoot).startsWith("openclaw-deploy-bridge-42-")
  ) {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}
