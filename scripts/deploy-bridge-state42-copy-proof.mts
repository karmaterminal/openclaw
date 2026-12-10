import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const [argument, ...extra] = process.argv.slice(2);
if (!argument || extra.length) {
  console.error(
    "Usage: node --import ./scripts/tsx.mjs scripts/deploy-bridge-state42-copy-proof.mts <state-db-path>",
  );
  process.exit(2);
}
const sourcePath = path.resolve(argument);
const tempParent = fs.realpathSync(os.tmpdir());
const root = fs.mkdtempSync(path.join(tempParent, "openclaw-state42-copy-proof-"));
const copyPath = path.join(root, "state", "openclaw.sqlite");
const homePath = path.join(root, "home");
const configPath = path.join(root, "openclaw.json");
const logPath = path.join(root, "logs", "copy-proof.log");
const tmpPath = path.join(root, "tmp");
for (const directory of [
  path.dirname(copyPath),
  path.dirname(logPath),
  tmpPath,
  path.join(homePath, ".config"),
  path.join(homePath, ".local", "state"),
  path.join(homePath, ".cache"),
]) {
  fs.mkdirSync(directory, { recursive: true });
}
fs.writeFileSync(configPath, JSON.stringify({ logging: { file: logPath } }));
Object.assign(process.env, {
  OPENCLAW_STATE_DIR: root,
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

function assertIsolated(label: string, target: string | undefined): void {
  if (!target) {
    throw new Error(`isolation path escaped temporary root: ${label}`);
  }
  const relative = path.relative(root, path.resolve(target));
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`isolation path escaped temporary root: ${label}`);
  }
  const resolved = path.resolve(target);
  const existing = fs.statSync(resolved, { throwIfNoEntry: false });
  const actual = fs.realpathSync(existing ? resolved : path.dirname(resolved));
  const actualRelative = path.relative(fs.realpathSync(root), actual);
  if (
    actualRelative === ".." ||
    actualRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(actualRelative)
  ) {
    throw new Error(`isolation path escaped temporary root: ${label}`);
  }
}

type FileFact = {
  exists: boolean;
  size?: string;
  mtimeNs?: string;
  birthtimeNs?: string;
  sha256?: string;
};
const members = ["", "-wal", "-shm", "-journal"] as const;
function sourceSnapshot(): Record<string, FileFact> {
  return Object.fromEntries(
    members.map((suffix) => {
      const filename = `${sourcePath}${suffix}`;
      const stat = fs.statSync(filename, { bigint: true, throwIfNoEntry: false });
      if (!stat) {
        return [suffix || "main", { exists: false }];
      }
      if (!stat.isFile()) {
        throw new Error(`source database member is not a regular file: ${suffix || "main"}`);
      }
      const hash = createHash("sha256");
      const fd = fs.openSync(filename, "r");
      try {
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        for (
          let count = fs.readSync(fd, buffer, 0, buffer.length, null);
          count > 0;
          count = fs.readSync(fd, buffer, 0, buffer.length, null)
        ) {
          hash.update(buffer.subarray(0, count));
        }
      } finally {
        fs.closeSync(fd);
      }
      return [
        suffix || "main",
        {
          exists: true,
          size: String(stat.size),
          mtimeNs: String(stat.mtimeNs),
          birthtimeNs: String(stat.birthtimeNs),
          sha256: hash.digest("hex"),
        },
      ];
    }),
  );
}

function externalOwners(): string[] {
  const filenames = members
    .map((suffix) => `${sourcePath}${suffix}`)
    .filter((filename) => fs.statSync(filename, { throwIfNoEntry: false }));
  if (!filenames.length) {
    throw new Error("source database is missing");
  }
  const fds = filenames.map((filename) => fs.openSync(filename, "r"));
  try {
    const result = spawnSync("lsof", ["-t", "--", ...filenames], {
      encoding: "utf8",
      timeout: 10_000,
    });
    if (result.error || result.status !== 0 || result.signal || result.stderr?.trim()) {
      throw new Error(
        `source owner probe failed: ${result.error?.message || result.stderr?.trim() || `exit ${String(result.status)}`}`,
      );
    }
    const owners = (result.stdout ?? "").split(/\s+/u).filter(Boolean);
    if (!owners.includes(String(process.pid)) || owners.some((pid) => !/^\d+$/u.test(pid))) {
      throw new Error("source owner probe failed: probe file descriptors were not observed");
    }
    return [...new Set(owners.filter((pid) => pid !== String(process.pid)))];
  } finally {
    fds.forEach((fd) => fs.closeSync(fd));
  }
}

type CatalogEntry = { type: string; name: string; table: string; sqlHash: string | null };
function inspect() {
  using db = new DatabaseSync(copyPath, { readOnly: true });
  const integrity = db
    .prepare("PRAGMA integrity_check")
    .all()
    .map((row) => row.integrity_check);
  const userVersion = db.prepare("PRAGMA user_version").get()?.user_version;
  const schemaVersion = db
    .prepare("SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'")
    .get()?.schema_version;
  const contentVersion = db
    .prepare(
      "SELECT value_json FROM config_machine_state WHERE state_key = 'state.schema.contentVersion'",
    )
    .get()?.value_json;
  const catalog: CatalogEntry[] = db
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
        table: row.tbl_name,
        sqlHash: row.sql === null ? null : createHash("sha256").update(row.sql).digest("hex"),
      };
    });
  const tables = catalog.filter((entry) => entry.type === "table").map((entry) => entry.name);
  const counts = Object.fromEntries(
    tables.map((table) => [
      table,
      db.prepare(`SELECT count(*) AS count FROM "${table.replaceAll('"', '""')}"`).get()?.count,
    ]),
  );
  const hasColumn = (table: string, column: string) =>
    db
      .prepare(`PRAGMA table_info("${table}")`)
      .all()
      .some((row) => row.name === column);
  const migrationFacts = {
    pendingProvisionCandidates: db
      .prepare(`SELECT count(*) AS count FROM worker_environments
      WHERE (state IN ('requested', 'provisioning') AND lease_id IS NULL
        OR state = 'bootstrapping' AND owner_epoch = 0)`)
      .get()?.count,
    unavailableProvisionSources: hasColumn("worker_environments", "provision_source_json")
      ? db
          .prepare(`SELECT count(*) AS count FROM worker_environments
          WHERE provision_source_json = '{"kind":"unavailable"}'`)
          .get()?.count
      : undefined,
    nonNullProvisionSources: hasColumn("worker_environments", "provision_source_json")
      ? db
          .prepare(
            "SELECT count(*) AS count FROM worker_environments WHERE provision_source_json IS NOT NULL",
          )
          .get()?.count
      : undefined,
    nullRequesterProfiles: hasColumn("operator_approvals", "requested_by_profile_id")
      ? db
          .prepare(
            "SELECT count(*) AS count FROM operator_approvals WHERE requested_by_profile_id IS NULL",
          )
          .get()?.count
      : undefined,
    nullLossRecoveries: hasColumn("worker_session_placements", "confirmed_loss_recovery_json")
      ? db
          .prepare(
            "SELECT count(*) AS count FROM worker_session_placements WHERE confirmed_loss_recovery_json IS NULL",
          )
          .get()?.count
      : undefined,
  };
  return { integrity, userVersion, schemaVersion, contentVersion, catalog, counts, migrationFacts };
}

let beforeSource: Record<string, FileFact> | undefined;
let afterSource: Record<string, FileFact> | undefined;
let beforeCopy: ReturnType<typeof inspect> | undefined;
let afterCopy: ReturnType<typeof inspect> | undefined;
let ownersBefore: string[] = [];
let ownersAfter: string[] = [];
let cleanupRemoved = false;
let failure: string | undefined;
let migrationChanges: string[] = [];
let dropped: CatalogEntry[] = [];
let changed: CatalogEntry[] = [];
let isolated = false;
const expectedChangedTables = new Set([
  "worker_environments",
  "operator_approvals",
  "worker_session_placements",
]);

function checkCustody(): string[] {
  if (!beforeSource) {
    return [];
  }
  ownersAfter = externalOwners();
  afterSource = sourceSnapshot();
  const reasons: string[] = [];
  if (JSON.stringify(beforeSource.main) !== JSON.stringify(afterSource.main)) {
    reasons.push("source database changed during copy proof");
  }
  const sidecars = members
    .slice(1)
    .filter(
      (suffix) => JSON.stringify(beforeSource?.[suffix]) !== JSON.stringify(afterSource?.[suffix]),
    );
  if (sidecars.length) {
    reasons.push(`source sidecar changed: ${sidecars.join(", ")}`);
  }
  const owners = [...new Set([...ownersBefore, ...ownersAfter])];
  if (owners.length) {
    reasons.push(`external source owner present: ${owners.join(", ")}`);
  }
  return reasons;
}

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
    copy: copyPath,
  })) {
    assertIsolated(label, target);
  }
  const [state, statePaths, config, stateDir, loggingPath, logging] = await Promise.all([
    import("../src/state/openclaw-state-db.js"),
    import("../src/state/openclaw-state-db.paths.js"),
    import("../src/config/paths.js"),
    import("../src/config/state-dir.js"),
    import("../src/logging/log-file-path.js"),
    import("../src/logging/config.js"),
  ]);
  assertIsolated("resolved state", stateDir.resolveStateDir());
  assertIsolated("resolved config", config.resolveConfigPath());
  assertIsolated(
    "resolved log",
    await loggingPath.resolveConfiguredLogFilePath({ logging: logging.readLoggingConfig() }),
  );
  if (statePaths.resolveOpenClawStateSqlitePath(env) !== copyPath) {
    throw new Error("resolved state database is not isolated copy");
  }
  isolated = true;
  if (/\s/u.test(copyPath)) {
    throw new Error("Temporary backup path contains whitespace");
  }
  ownersBefore = externalOwners();
  if (ownersBefore.length) {
    throw new Error(`external source owner present: ${ownersBefore.join(", ")}`);
  }
  beforeSource = sourceSnapshot();
  const header = Buffer.alloc(100);
  const fd = fs.openSync(sourcePath, "r");
  try {
    if (fs.readSync(fd, header, 0, header.length, 0) !== header.length) {
      throw new Error("source database header is incomplete");
    }
  } finally {
    fs.closeSync(fd);
  }
  if (
    !(beforeSource["-wal"]?.exists && beforeSource["-shm"]?.exists) &&
    (header[18] === 2 || beforeSource["-journal"]?.exists)
  ) {
    throw new Error("read-only source open could create or alter SQLite sidecars");
  }
  const backup = spawnSync("sqlite3", ["-readonly", sourcePath, `.backup ${copyPath}`], {
    encoding: "utf8",
    env,
  });
  if (backup.status !== 0) {
    throw new Error(
      `sqlite3 read-only backup failed: ${backup.error?.message || backup.stderr.trim()}`,
    );
  }
  const custodyAfterBackup = checkCustody();
  if (custodyAfterBackup.length) {
    throw new Error(custodyAfterBackup.join("; "));
  }
  beforeCopy = inspect();
  if (beforeCopy.integrity.length !== 1 || beforeCopy.integrity[0] !== "ok") {
    throw new Error("pre-migration integrity_check did not return exactly ok");
  }
  if (beforeCopy.userVersion !== 39 || beforeCopy.schemaVersion !== 39) {
    throw new Error(
      `copy is not state schema 39 (user_version=${String(beforeCopy.userVersion)}, schema_meta=${String(beforeCopy.schemaVersion)})`,
    );
  }
  const prepared = await state.prepareOpenClawStateDatabaseSchema({ env }, "doctor-preparation");
  if (prepared.failure || prepared.warnings.length) {
    throw new Error(
      `runtime schema preparation failed: ${prepared.warnings.join("; ") || String(prepared.failure)}`,
    );
  }
  migrationChanges = prepared.changes;
  const opened = await state.openOpenClawStateDatabaseForDoctor({ env });
  if (opened.path !== copyPath) {
    throw new Error("runtime opened a database outside isolated copy");
  }
  await state.closeOpenClawStateDatabaseAsync();
  const ordinary = state.openOpenClawStateDatabase({ env });
  if (ordinary.path !== copyPath) {
    throw new Error("ordinary runtime opened a database outside isolated copy");
  }
  await state.closeOpenClawStateDatabaseAsync();
  afterCopy = inspect();
  const custodyAfterMigration = checkCustody();
  if (custodyAfterMigration.length) {
    throw new Error(custodyAfterMigration.join("; "));
  }
  const post = new Map(afterCopy.catalog.map((entry) => [`${entry.type}:${entry.name}`, entry]));
  dropped = beforeCopy.catalog.filter((entry) => !post.has(`${entry.type}:${entry.name}`));
  changed = beforeCopy.catalog.filter((entry) => {
    const successor = post.get(`${entry.type}:${entry.name}`);
    return successor && (successor.sqlHash !== entry.sqlHash || successor.table !== entry.table);
  });
  const reasons: string[] = [];
  if (afterCopy.integrity.length !== 1 || afterCopy.integrity[0] !== "ok") {
    reasons.push("post-migration integrity_check did not return exactly ok");
  }
  if (
    afterCopy.userVersion !== 42 ||
    afterCopy.schemaVersion !== 42 ||
    afterCopy.contentVersion !== "42"
  ) {
    reasons.push("post-migration version markers are not schema 42");
  }
  if (
    afterCopy.migrationFacts.unavailableProvisionSources !==
      beforeCopy.migrationFacts.pendingProvisionCandidates ||
    afterCopy.migrationFacts.nonNullProvisionSources !==
      beforeCopy.migrationFacts.pendingProvisionCandidates ||
    afterCopy.migrationFacts.nullRequesterProfiles !== beforeCopy.counts.operator_approvals ||
    afterCopy.migrationFacts.nullLossRecoveries !== beforeCopy.counts.worker_session_placements
  ) {
    reasons.push("v40-v42 row migration facts do not match the v39 source");
  }
  const unexpectedCatalog = [...dropped, ...changed].filter(
    (entry) =>
      entry.type !== "table" || !expectedChangedTables.has(entry.name) || dropped.includes(entry),
  );
  if (unexpectedCatalog.length) {
    reasons.push(
      `unexpected catalog drop or change: ${unexpectedCatalog.map((entry) => entry.name).join(", ")}`,
    );
  }
  for (const [table, count] of Object.entries(beforeCopy.counts)) {
    if (afterCopy.counts[table] !== count) {
      reasons.push(
        `row count changed for ${table}: ${String(count)} -> ${String(afterCopy.counts[table])}`,
      );
    }
  }
  const newTables = Object.keys(afterCopy.counts).filter((table) => !(table in beforeCopy.counts));
  if (newTables.length) {
    reasons.push(`unexpected new tables: ${newTables.join(", ")}`);
  }
  if (reasons.length) {
    throw new Error(reasons.join("; "));
  }
} catch (error) {
  failure = error instanceof Error ? error.message : String(error);
  try {
    const custody = checkCustody();
    if (custody.length) {
      failure += `; ${custody.join("; ")}`;
    }
  } catch (custodyError) {
    failure += `; source custody recheck failed: ${String(custodyError)}`;
  }
} finally {
  try {
    if (
      fs.realpathSync(path.dirname(root)) !== tempParent ||
      !path.basename(root).startsWith("openclaw-state42-copy-proof-")
    ) {
      failure = `${failure ? `${failure}; ` : ""}cleanup guard rejected temporary root`;
    } else {
      fs.rmSync(root, { recursive: true, force: true });
      cleanupRemoved = !fs.existsSync(root);
      if (!cleanupRemoved) {
        failure = `${failure ? `${failure}; ` : ""}temp copy not removed`;
      }
    }
  } catch (error) {
    failure = `${failure ? `${failure}; ` : ""}cleanup failed: ${String(error)}`;
  }
}
console.log(
  JSON.stringify(
    {
      input: { sourcePath, sha256: beforeSource?.main?.sha256 },
      proof: {
        before: beforeCopy,
        after: afterCopy,
        migrationChanges,
        catalogDropped: dropped,
        catalogChanged: changed,
        expectedChangedTables: [...expectedChangedTables],
      },
      custody: { before: beforeSource, after: afterSource, ownersBefore, ownersAfter },
      runtime: {
        stateSchema: 42,
        path: [
          "prepareOpenClawStateDatabaseSchema",
          "openOpenClawStateDatabaseForDoctor",
          "openOpenClawStateDatabase",
        ],
      },
      proofTree: { isolated, sourceWritten: false },
      cleanup: { removed: cleanupRemoved },
      verdict: failure ? "FAIL" : "PASS",
      reason: failure,
    },
    null,
    2,
  ),
);
if (failure) {
  console.error(`VERDICT: FAIL (${failure})`);
  process.exitCode = 1;
} else {
  console.log("VERDICT: PASS");
}
