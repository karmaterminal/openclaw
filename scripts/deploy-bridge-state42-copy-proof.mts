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

type CatalogEntry = { type: string; name: string; table: string; sql: string | null };
const normalizeSql = (sql: string) => sql.replace(/\r\n?/gu, "\n").trim();

const catalogChanges = [
  {
    type: "table",
    name: "worker_environments",
    column: "provision_source_json TEXT",
    source: "src/state/openclaw-state-db-schema-v40-worker-provision-source.ts:12",
  },
  {
    type: "table",
    name: "operator_approvals",
    column: "requested_by_profile_id TEXT",
    source: "src/state/openclaw-state-db-schema-v41-approval-profile.ts:12",
  },
  {
    type: "table",
    name: "worker_session_placements",
    column: "confirmed_loss_recovery_json TEXT",
    source: "src/state/openclaw-state-db-schema-v42-worker-loss-recovery.ts:13",
  },
] as const;
const catalogAdditions: CatalogEntry[] = [];

function expectedCatalog(before: CatalogEntry[]): CatalogEntry[] {
  const expected = new Map(before.map((entry) => [`${entry.type}:${entry.name}`, entry]));
  for (const change of catalogChanges) {
    const key = `${change.type}:${change.name}`;
    const predecessor = expected.get(key);
    if (!predecessor?.sql) {
      throw new Error(`allowlisted predecessor is missing: ${key}`);
    }
    using scratch = new DatabaseSync(":memory:");
    scratch.exec(predecessor.sql);
    scratch.exec(`ALTER TABLE "${change.name}" ADD COLUMN ${change.column}`);
    const sql = scratch
      .prepare("SELECT sql FROM sqlite_schema WHERE type = ? AND name = ?")
      .get(change.type, change.name)?.sql;
    if (typeof sql !== "string") {
      throw new Error(`allowlisted successor is missing: ${key}`);
    }
    expected.set(key, { ...predecessor, sql: normalizeSql(sql) });
  }
  for (const addition of catalogAdditions) {
    const key = `${addition.type}:${addition.name}`;
    if (expected.has(key)) {
      throw new Error(`allowlisted addition already exists: ${key}`);
    }
    expected.set(key, addition);
  }
  return [...expected.values()].toSorted(
    (a, b) =>
      a.type.localeCompare(b.type) ||
      a.name.localeCompare(b.name) ||
      a.table.localeCompare(b.table),
  );
}

function listProofTree(): string[] {
  const entries: string[] = [];
  const walk = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      assertIsolated("proof tree member", target);
      entries.push(path.relative(root, target));
      if (entry.isDirectory()) {
        walk(target);
      }
    }
  };
  walk(root);
  return entries.toSorted();
}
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
        sql: row.sql === null ? null : normalizeSql(row.sql),
      };
    });
  const tables = catalog.filter((entry) => entry.type === "table").map((entry) => entry.name);
  const counts = Object.fromEntries(
    tables.map((table) => [
      table,
      db.prepare(`SELECT count(*) AS count FROM "${table.replaceAll('"', '""')}"`).get()?.count,
    ]),
  );
  const machineStateKeys = db
    .prepare("SELECT state_key FROM config_machine_state ORDER BY state_key")
    .all()
    .map((row) => String(row.state_key));
  const acpReplayCompletion = db
    .prepare(
      "SELECT value_json FROM config_machine_state WHERE state_key = 'state.repair.acpReplayUtf8Accounting'",
    )
    .get()?.value_json;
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
  return {
    integrity,
    userVersion,
    schemaVersion,
    contentVersion,
    catalog,
    counts,
    machineStateKeys,
    acpReplayCompletion,
    migrationFacts,
  };
}

let beforeSource: Record<string, FileFact> | undefined;
let afterSource: Record<string, FileFact> | undefined;
let beforeCopy: ReturnType<typeof inspect> | undefined;
let afterCopy: ReturnType<typeof inspect> | undefined;
let ownersBefore: string[] = [];
let ownersAfter: string[] = [];
let cleanupRemoved = false;
let failure: string | undefined;
const migrationChanges: string[] = [];
let dropped: CatalogEntry[] = [];
let changed: CatalogEntry[] = [];
let added: CatalogEntry[] = [];
let unexpectedCatalog: string[] = [];
let proofTreeBefore: string[] = [];
let proofTreeAfter: string[] = [];
let isolated = false;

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
  {
    using copy = new DatabaseSync(copyPath);
    const checkpoint = copy.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (checkpoint?.busy !== 0) {
      throw new Error("copy WAL checkpoint did not complete");
    }
    if (copy.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete") {
      throw new Error("copy journal mode is not DELETE");
    }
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
  const [credentialMigration, credentialReceipt, credentialStore, credentialIdentity, nodeSqlite] =
    await Promise.all([
      import("../src/infra/client-credential-migration.js"),
      import("../src/infra/client-credential-readiness.js"),
      import("../src/infra/client-credential-store.js"),
      import("../src/infra/client-credential-receipt.js"),
      import("../src/infra/node-sqlite.js"),
    ]);
  const sharedFile = credentialIdentity.readClientCredentialFileIdentity(copyPath);
  if (!sharedFile) {
    throw new Error("isolated copy has no file identity");
  }
  const companion = credentialStore.openClientCredentialCustody(env, {
    createIfMissing: true,
    migration: true,
  });
  if (!companion?.created) {
    companion?.close();
    throw new Error("synthetic local credential companion was not created");
  }
  try {
    using copy = nodeSqlite.openNodeSqliteDatabase(copyPath);
    credentialReceipt.writeClientCredentialReceipt(
      companion.database,
      {
        format: 1,
        source: credentialMigration.readClientCredentialBootstrapSource(copy, sharedFile.path),
        sharedFile,
        legacyImports: {},
      },
      "complete",
    );
  } finally {
    companion.close();
  }
  proofTreeBefore = listProofTree();
  const { prepareDoctorDatabasePreflight } =
    await import("../src/commands/doctor-database-preflight.js");
  const { beginDoctorMaintenance } = await import("../src/commands/doctor-maintenance.js");
  const { prepareDoctorDatabaseMigrations } =
    await import("../src/commands/doctor-schema-migrations.js");
  const { migrateLegacyMediaPersistence } =
    await import("../src/infra/state-migrations.media-persistence.js");
  const report = (result: { changes: string[]; warnings: string[]; failure?: unknown }) => {
    if (result.failure || result.warnings.length) {
      throw new Error(
        `systemd activation migration failed: ${result.warnings.join("; ") || String(result.failure)}`,
      );
    }
    migrationChanges.push(...result.changes);
  };
  const initial = await prepareDoctorDatabasePreflight();
  if (!initial.pendingMigrations?.some((entry) => entry.path === copyPath)) {
    throw new Error("systemd activation preflight did not find the v39 copy");
  }
  const runtime = {
    log: (...args: unknown[]) => migrationChanges.push(...args.map(String)),
    error: (...args: unknown[]) => {
      throw new Error(`systemd activation reported: ${args.map(String).join(" ")}`);
    },
    exit: (code: number) => {
      throw new Error(`systemd activation attempted runtime exit ${code}`);
    },
  };
  const maintenance = await beginDoctorMaintenance({
    root: null,
    options: { repair: true, nonInteractive: true },
    runtime,
    waitForMaintenance: true,
  });
  if (!maintenance) {
    throw new Error("systemd activation requires Doctor maintenance ownership");
  }
  try {
    await maintenance.run(async () => {
      const schemas = await prepareDoctorDatabasePreflight();
      if (!schemas.pendingMigrations?.some((entry) => entry.path === copyPath)) {
        throw new Error("systemd activation maintenance preflight did not find the v39 copy");
      }
      const discovery = schemas.agentDatabaseMigrationDiscovery;
      const targets = discovery?.discovery.schemaTargets ?? [];
      const prepared = await prepareDoctorDatabaseMigrations({
        env,
        databasePaths: targets.map((target) => target.path),
        agentDatabaseTargets: targets,
        pendingDatabasePaths: schemas.pendingMigrations.map((entry) => entry.path),
        pendingMigrations: schemas.pendingMigrations,
      });
      report(prepared);
      if (discovery) {
        discovery.versionMigrations = prepared.versionMigrations;
      }
      report(await state.prepareOpenClawStateDatabaseSchema({ env }, "doctor"));
      report(await migrateLegacyMediaPersistence({ env, preparedDiscovery: discovery }));
    });
  } finally {
    await maintenance.release();
  }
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
  proofTreeAfter = listProofTree();
  afterCopy = inspect();
  const custodyAfterMigration = checkCustody();
  if (custodyAfterMigration.length) {
    throw new Error(custodyAfterMigration.join("; "));
  }
  const post = new Map(afterCopy.catalog.map((entry) => [`${entry.type}:${entry.name}`, entry]));
  const pre = new Map(beforeCopy.catalog.map((entry) => [`${entry.type}:${entry.name}`, entry]));
  dropped = beforeCopy.catalog.filter((entry) => !post.has(`${entry.type}:${entry.name}`));
  changed = beforeCopy.catalog.filter((entry) => {
    const successor = post.get(`${entry.type}:${entry.name}`);
    return successor && (successor.sql !== entry.sql || successor.table !== entry.table);
  });
  added = afterCopy.catalog.filter((entry) => !pre.has(`${entry.type}:${entry.name}`));
  const expected = expectedCatalog(beforeCopy.catalog);
  const expectedByKey = new Map(expected.map((entry) => [`${entry.type}:${entry.name}`, entry]));
  unexpectedCatalog = [
    ...new Set([
      ...expected
        .filter(
          (entry) =>
            JSON.stringify(post.get(`${entry.type}:${entry.name}`)) !== JSON.stringify(entry),
        )
        .map((entry) => `${entry.type}:${entry.name}`),
      ...afterCopy.catalog
        .filter((entry) => !expectedByKey.has(`${entry.type}:${entry.name}`))
        .map((entry) => `${entry.type}:${entry.name}`),
    ]),
  ].toSorted();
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
  if (unexpectedCatalog.length) {
    reasons.push(`unexpected catalog entries: ${unexpectedCatalog.join(", ")}`);
  }
  for (const [table, count] of Object.entries(beforeCopy.counts)) {
    if (table === "config_machine_state") {
      const expectedKeys = [
        ...new Set([...beforeCopy.machineStateKeys, "state.repair.acpReplayUtf8Accounting"]),
      ].toSorted((a, b) => a.localeCompare(b));
      if (
        JSON.stringify(afterCopy.machineStateKeys) !== JSON.stringify(expectedKeys) ||
        afterCopy.acpReplayCompletion !== "true" ||
        afterCopy.counts[table] !== expectedKeys.length
      ) {
        reasons.push("unexpected config_machine_state rows after Doctor repair");
      }
      continue;
    }
    if (afterCopy.counts[table] !== count) {
      reasons.push(
        `row count changed for ${table}: ${String(count)} -> ${String(afterCopy.counts[table])}`,
      );
    }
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
        catalogAdded: added,
        catalogUnexpected: unexpectedCatalog,
        catalogAllowlist: {
          changes: catalogChanges,
          additions: catalogAdditions,
          indexes: [],
          views: [],
          triggers: [],
        },
      },
      custody: { before: beforeSource, after: afterSource, ownersBefore, ownersAfter },
      runtime: {
        stateSchema: 42,
        // Activation's inner steps, called directly in its order. The outer
        // prepareSystemdGatewayActivation gates (service gate, assertRepairable,
        // config-stability checks, retry wrapper) do not run here; the later
        // rehearsal must cover them. The root listing shows what landed inside the isolated
        // root; it does not prove nothing was written outside it.
        migrationPath: "isolated-activation-inner-sequence",
        notExecuted: [
          "prepareSystemdGatewayActivation service gate",
          "assertRepairable",
          "beforeStatePreparation config-stability checks",
          "acquireWithWait retry wrapper",
        ],
        path: [
          "prepareDoctorDatabasePreflight:src/cli/gateway-cli/systemd-activation.ts:66",
          "beginDoctorMaintenance:src/cli/gateway-cli/systemd-activation.ts:83-88",
          "prepareDoctorDatabasePreflight:src/cli/gateway-cli/systemd-activation.ts:109",
          "prepareDoctorDatabaseMigrations:src/cli/gateway-cli/systemd-activation.ts:135-141",
          "prepareOpenClawStateDatabaseSchema(doctor):src/cli/gateway-cli/systemd-activation.ts:152",
          "migrateLegacyMediaPersistence:src/cli/gateway-cli/systemd-activation.ts:154",
          "openOpenClawStateDatabaseForDoctor",
          "openOpenClawStateDatabase",
        ],
      },
      proofTree: {
        isolated,
        syntheticCredentialCompanion: true,
        before: proofTreeBefore,
        after: proofTreeAfter,
        sourceWritten: false,
      },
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
