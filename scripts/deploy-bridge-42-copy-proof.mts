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
  ] = await Promise.all([
    import("../src/state/openclaw-agent-db.paths.js"),
    import("../src/state/openclaw-state-db.js"),
    import("../src/state/openclaw-agent-db-maintenance-lease.js"),
    import("../src/state/openclaw-agent-db-schema.js"),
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

  const inspect = () => {
    using database = new DatabaseSync(copyPath, { readOnly: true });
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
    const rowCounts = Object.fromEntries(
      tables.map((table) => [
        table,
        database.prepare(`SELECT count(*) AS count FROM "${table.replaceAll('"', '""')}"`).get()
          ?.count,
      ]),
    );
    const catalogDigest = database
      .prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name")
      .all()
      .map((row) => {
        if (
          typeof row.type !== "string" ||
          typeof row.name !== "string" ||
          (row.sql !== null && typeof row.sql !== "string")
        ) {
          throw new Error("Invalid SQLite catalog entry");
        }
        return {
          type: row.type,
          name: row.name,
          sqlHash: row.sql === null ? null : createHash("sha256").update(row.sql).digest("hex"),
        };
      });
    return {
      versionMetadata: {
        userVersion: database.prepare("PRAGMA user_version").get()?.user_version,
        ...metadata,
      },
      tables,
      rowCounts,
      catalogDigest,
      integrityCheck: database.prepare("PRAGMA integrity_check").get()?.integrity_check,
    };
  };

  const before = inspect();
  const database = new DatabaseSync(copyPath);
  try {
    await withAgentDatabaseMaintenanceLease({ env }, async () =>
      ensureOpenClawAgentDatabaseSchema(database, { agentId, env }),
    );
  } finally {
    database.close();
  }
  const after = inspect();
  const current = new Map(
    after.catalogDigest.map((entry) => [`${entry.type}:${entry.name}`, entry]),
  );
  const catalogDropped = before.catalogDigest.filter(
    (entry) => !current.has(`${entry.type}:${entry.name}`),
  );
  const catalogChanged = before.catalogDigest.filter(
    (entry) =>
      (entry.type === "index" || entry.type === "trigger") &&
      current.get(`${entry.type}:${entry.name}`)?.sqlHash !== entry.sqlHash,
  );
  console.log(JSON.stringify({ before, after, catalogDropped, catalogChanged }, null, 2));
  if (catalogDropped.length > 0 || catalogChanged.length > 0) {
    process.exitCode = 1;
  }
} catch {
  console.error("Copy proof failed; no seat database was opened for write.");
  process.exitCode = 1;
} finally {
  if (
    path.dirname(temporaryRoot) === os.tmpdir() &&
    path.basename(temporaryRoot).startsWith("openclaw-deploy-bridge-42-")
  ) {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}
