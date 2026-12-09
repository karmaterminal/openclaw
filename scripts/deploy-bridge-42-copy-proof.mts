#!/usr/bin/env node
/** Inspect a seat's agent database only through sqlite3's read-only .backup into isolated state. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const [sourceArgument, agentId, mode, ...extraArguments] = process.argv.slice(2);
if (
  !sourceArgument ||
  !agentId ||
  !/^[a-z0-9][a-z0-9_-]*$/u.test(agentId) ||
  (mode !== undefined && mode !== "--live-source") ||
  extraArguments.length > 0
) {
  console.error(
    "Usage: node --import ./scripts/tsx.mjs scripts/deploy-bridge-42-copy-proof.mts <agent-db-path> <agent-id> [--live-source]",
  );
  process.exit(2);
}
const sourcePath = sourceArgument;
const liveSource = mode === "--live-source";

const originalTmpParent = fs.realpathSync(os.tmpdir());
const temporaryRoot = fs.mkdtempSync(path.join(originalTmpParent, "openclaw-deploy-bridge-42-"));
const configPath = path.join(temporaryRoot, "openclaw.json");
const logPath = path.join(temporaryRoot, "logs", "copy-proof.log");
const homePath = path.join(temporaryRoot, "home");
const tmpPath = path.join(temporaryRoot, "tmp");
fs.mkdirSync(path.dirname(logPath), { recursive: true });
fs.mkdirSync(homePath);
fs.mkdirSync(tmpPath);
fs.mkdirSync(path.join(homePath, ".config"));
fs.mkdirSync(path.join(homePath, ".local", "state"), { recursive: true });
fs.mkdirSync(path.join(homePath, ".cache"));
fs.writeFileSync(configPath, JSON.stringify({ logging: { file: logPath } }));
Object.assign(process.env, {
  OPENCLAW_STATE_DIR: temporaryRoot,
  OPENCLAW_CONFIG_PATH: configPath,
  OPENCLAW_HOME: homePath,
  HOME: homePath,
  USERPROFILE: homePath,
  XDG_CONFIG_HOME: path.join(homePath, ".config"),
  XDG_STATE_HOME: path.join(homePath, ".local", "state"),
  XDG_CACHE_HOME: path.join(homePath, ".cache"),
  TMPDIR: tmpPath,
  TMP: tmpPath,
  TEMP: tmpPath,
  OPENCLAW_INTERNAL_WORKER_TMPDIR: tmpPath,
  OPENCLAW_PROFILE: "default",
  OPENCLAW_TEST_FILE_LOG: "0",
  OPENCLAW_LOG_LEVEL: "error",
});
const env = process.env;

function assertIsolatedPath(label: string, target: string | undefined): void {
  if (!target) {
    throw new Error(`isolation path escaped temporary root: ${label}`);
  }
  const relative = path.relative(temporaryRoot, path.resolve(target));
  if (relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
    throw new Error(`isolation path escaped temporary root: ${label}`);
  }
  const resolved = path.resolve(target);
  const existing = fs.statSync(resolved, { throwIfNoEntry: false });
  const realLocation = fs.realpathSync(existing ? resolved : path.dirname(resolved));
  const realRelative = path.relative(fs.realpathSync(temporaryRoot), realLocation);
  if (
    realRelative.startsWith(`..${path.sep}`) ||
    realRelative === ".." ||
    path.isAbsolute(realRelative)
  ) {
    throw new Error(`isolation path escaped temporary root: ${label}`);
  }
}

type SourceFileSnapshot = {
  exists: boolean;
  size?: string;
  mtime_ns?: string;
  birthtime_ns?: string;
  sha256?: string;
};

function snapshotSourceFiles(): Record<string, SourceFileSnapshot> {
  const result: Record<string, SourceFileSnapshot> = {};
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const filename = `${sourcePath}${suffix}`;
    const stat = fs.statSync(filename, { bigint: true, throwIfNoEntry: false });
    if (!stat) {
      result[suffix || "main"] = { exists: false };
      continue;
    }
    if (!stat.isFile()) {
      throw new Error(`source database member is not a regular file: ${suffix || "main"}`);
    }
    const hash = createHash("sha256");
    const file = fs.openSync(filename, "r");
    try {
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      for (
        let bytes = fs.readSync(file, buffer, 0, buffer.length, null);
        bytes > 0;
        bytes = fs.readSync(file, buffer, 0, buffer.length, null)
      ) {
        hash.update(buffer.subarray(0, bytes));
      }
    } finally {
      fs.closeSync(file);
    }
    result[suffix || "main"] = {
      exists: true,
      size: String(stat.size),
      mtime_ns: String(stat.mtimeNs),
      birthtime_ns: String(stat.birthtimeNs),
      sha256: hash.digest("hex"),
    };
  }
  return result;
}

let sourceBefore: Record<string, SourceFileSnapshot> | undefined;
let sourceOwnersBefore: string[] = [];
let sourceReadOnlySafe = false;
let sourceCustodyReported = false;
let observedExternalOwner = false;
function externalSourceOwners(): string[] {
  // lsof exits 1 for a named file with no owners. Brief read-only FDs make a
  // healthy zero-external-owner probe exit 0, before any SQLite source open.
  const probeFds: number[] = [];
  try {
    const members = ["", "-wal", "-shm", "-journal"]
      .map((suffix) => `${sourcePath}${suffix}`)
      .filter((filename) => fs.statSync(filename, { throwIfNoEntry: false }));
    if (members.length === 0) {
      throw new Error("source database is missing");
    }
    for (const filename of members) {
      probeFds.push(fs.openSync(filename, "r"));
    }
    const result = spawnSync("lsof", ["-t", "--", ...members], {
      encoding: "utf8",
      timeout: 10_000,
    });
    if (result.error || result.status !== 0 || result.signal || result.stderr?.trim()) {
      throw new Error(
        `source owner probe failed: ${result.error?.message || result.stderr?.trim() || `exit ${String(result.status)}${result.signal ? ` / signal ${result.signal}` : ""}`}`,
      );
    }
    const owners = (result.stdout ?? "").split(/\s+/u).filter(Boolean);
    if (!owners.includes(String(process.pid)) || owners.some((pid) => !/^\d+$/u.test(pid))) {
      throw new Error("source owner probe failed: probe file descriptors were not observed");
    }
    const external = [...new Set(owners.filter((pid) => pid !== String(process.pid)))];
    observedExternalOwner ||= external.length > 0;
    return external;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      reason.startsWith("source owner probe failed:")
        ? reason
        : `source owner probe failed: ${reason}`,
    );
  } finally {
    for (const fd of probeFds) {
      fs.closeSync(fd);
    }
  }
}
function checkSourceCustody(): string[] {
  const before = sourceBefore;
  if (!before || sourceCustodyReported) {
    return [];
  }
  sourceCustodyReported = true;
  const externalOwners = [...new Set([...sourceOwnersBefore, ...externalSourceOwners()])];
  const version =
    sourceReadOnlySafe && (liveSource || externalOwners.length === 0)
      ? spawnSync(
          "sqlite3",
          [
            "-readonly",
            sourcePath,
            "PRAGMA user_version; SELECT schema_version FROM schema_meta WHERE meta_key = 'primary';",
          ],
          { encoding: "utf8", env },
        )
      : undefined;
  const after = snapshotSourceFiles();
  const reasons: string[] = [];
  if (JSON.stringify(before.main) !== JSON.stringify(after.main)) {
    reasons.push("source database changed during copy proof");
  }
  if (version && (version.status !== 0 || version.stdout.trim() !== "42\n42")) {
    reasons.push("source database version/schema is not fork-42 after copy proof");
  }
  const sidecarChanges = ["-wal", "-shm", "-journal"].filter(
    (suffix) => JSON.stringify(before[suffix]) !== JSON.stringify(after[suffix]),
  );
  if (externalOwners.length > 0 && !liveSource) {
    reasons.push(`external source owner present: ${externalOwners.join(", ")}`);
  }
  if (sidecarChanges.length > 0 && (!liveSource || externalOwners.length === 0)) {
    reasons.push(`source sidecar changed: ${sidecarChanges.join(", ")}`);
  }
  console.log(
    JSON.stringify(
      {
        sourceCustody: {
          before,
          after,
          sidecarChanges,
          externalOwners,
        },
      },
      null,
      2,
    ),
  );
  return reasons;
}
let failureReason: string | undefined;
try {
  for (const [label, target] of Object.entries({
    state: env.OPENCLAW_STATE_DIR,
    config: env.OPENCLAW_CONFIG_PATH,
    home: env.OPENCLAW_HOME,
    processHome: env.HOME,
    userProfile: env.USERPROFILE,
    xdgConfig: env.XDG_CONFIG_HOME,
    xdgState: env.XDG_STATE_HOME,
    xdgCache: env.XDG_CACHE_HOME,
    temp: env.TMPDIR,
    workerTemp: env.OPENCLAW_INTERNAL_WORKER_TMPDIR,
  })) {
    assertIsolatedPath(label, target);
  }
  const [
    { resolveOpenClawAgentSqlitePath },
    { openOpenClawStateDatabase, closeOpenClawStateDatabase },
    { withAgentDatabaseMaintenanceLease },
    { ensureOpenClawAgentDatabaseSchema },
    { loadSqliteVecExtension },
    { resolveStateDir },
    { resolveConfigPath },
    { resolveConfiguredLogFilePath },
    { readLoggingConfig },
  ] = await Promise.all([
    import("../src/state/openclaw-agent-db.paths.js"),
    import("../src/state/openclaw-state-db.js"),
    import("../src/state/openclaw-agent-db-maintenance-lease.js"),
    import("../src/state/openclaw-agent-db-schema.js"),
    import("../src/infra/database-engine/sqlite-vec.js"),
    import("../src/config/state-dir.js"),
    import("../src/config/paths.js"),
    import("../src/logging/log-file-path.js"),
    import("../src/logging/config.js"),
  ]);
  assertIsolatedPath("resolved state", resolveStateDir());
  assertIsolatedPath("resolved config", resolveConfigPath());
  assertIsolatedPath(
    "resolved log",
    await resolveConfiguredLogFilePath({ logging: readLoggingConfig() }),
  );
  openOpenClawStateDatabase({ env });
  closeOpenClawStateDatabase();
  const copyPath = resolveOpenClawAgentSqlitePath({ agentId, env });
  fs.mkdirSync(path.dirname(copyPath), { recursive: true });
  assertIsolatedPath("copy", copyPath);
  if (/\s/u.test(copyPath)) {
    throw new Error("Temporary backup path contains whitespace");
  }
  sourceOwnersBefore = externalSourceOwners();
  if (sourceOwnersBefore.length > 0 && !liveSource) {
    throw new Error(`external source owner present: ${sourceOwnersBefore.join(", ")}`);
  }
  sourceBefore = snapshotSourceFiles();
  if (!sourceBefore.main?.exists) {
    throw new Error("source database is missing");
  }
  const header = Buffer.alloc(100);
  const source = fs.openSync(sourcePath, "r");
  try {
    if (fs.readSync(source, header, 0, header.length, 0) !== header.length) {
      throw new Error("source database header is incomplete");
    }
  } finally {
    fs.closeSync(source);
  }
  if (
    !(sourceBefore["-wal"]?.exists && sourceBefore["-shm"]?.exists) &&
    (header[18] === 2 || sourceBefore["-journal"]?.exists)
  ) {
    throw new Error("read-only source open could create or alter SQLite sidecars");
  }
  sourceReadOnlySafe = true;
  const backup = spawnSync("sqlite3", ["-readonly", sourcePath, `.backup ${copyPath}`], {
    encoding: "utf8",
    env,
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
  reasons.push(...checkSourceCustody());
  if (reasons.length > 0) {
    throw new Error(reasons.join("; "));
  }
} catch (error) {
  let reason = error instanceof Error ? error.message : String(error);
  try {
    const custodyReasons = checkSourceCustody();
    if (custodyReasons.length > 0) {
      reason = `${reason}; ${custodyReasons.join("; ")}`;
    }
  } catch (custodyError) {
    reason = `${reason}; source custody recheck failed: ${custodyError instanceof Error ? custodyError.message : String(custodyError)}`;
  }
  failureReason = reason;
} finally {
  try {
    if (
      fs.realpathSync(path.dirname(temporaryRoot)) !== originalTmpParent ||
      !path.basename(temporaryRoot).startsWith("openclaw-deploy-bridge-42-")
    ) {
      throw new Error("cleanup guard rejected temporary root");
    }
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  } catch (cleanupError) {
    failureReason = `${failureReason ? `${failureReason}; ` : ""}cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`;
  }
  if (fs.existsSync(temporaryRoot)) {
    failureReason = `temp copy not removed: ${temporaryRoot}${failureReason ? `; ${failureReason}` : ""}`;
  }
}
if (failureReason) {
  console.error(`VERDICT: FAIL (${failureReason})`);
  console.error("No seat database was opened for write.");
  process.exitCode = 1;
} else if (liveSource) {
  console.log(
    observedExternalOwner
      ? "VERDICT: PASS-QUALIFIED (external owner present; sidecar attribution impossible)"
      : "VERDICT: PASS-QUALIFIED (live-source mode; sidecar attribution not strict)",
  );
} else {
  console.log("VERDICT: PASS");
}
