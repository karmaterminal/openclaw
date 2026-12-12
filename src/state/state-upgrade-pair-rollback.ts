import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { formatErrorMessage } from "../infra/errors.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { isPathInside } from "../infra/path-guards.js";
import { backupNodeSqliteDatabase } from "../infra/sqlite-backup.js";
import { retireSqliteDatabaseAdmissionForPath } from "../infra/sqlite-database-admission.js";
import { copySqliteFile } from "../infra/sqlite-file-copy.js";
import { hashPublishedFileSync } from "../infra/sqlite-snapshot-file.js";
import { prepareSqliteReadOnlyLocation } from "../infra/sqlite-snapshot-source.js";
import { closeOpenClawAgentDatabasesAsync } from "./openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseAsync } from "./openclaw-state-db-cache.js";
import type { DatabaseTarget } from "./state-upgrade-databases.js";

const PAIR_ROLLBACK_MANIFEST_NAME = ".upgrade-pair-rollback.json";
const PAIR_ROLLBACK_INNER_MANIFEST_NAME = "manifest.json";
const PAIR_ROLLBACK_COMMITTED_NAME = "committed";
const PAIR_ROLLBACK_DIR_PREFIX = ".upgrade-pair-rollback-";
const COMPANIONS = ["-wal", "-shm", "-journal", ".seal"] as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const BACKUP_FILE_RE = /^\d+-[^/\\]+$/u;

type PairRollbackEntry = {
  readonly live: string;
  readonly physicalLive: string;
  readonly backup: string;
  readonly size: number;
  readonly sha256: string;
};

type PairRollbackManifest = {
  readonly v: 1;
  readonly runId: string;
  readonly backupDir: string;
  readonly entries: readonly PairRollbackEntry[];
};

export type NonTrialPairRollback = {
  readonly stateDir: string;
  readonly manifestPath: string;
  readonly backupDir: string;
  readonly manifest: PairRollbackManifest;
};

export type PairRollbackTarget = Pick<DatabaseTarget, "path" | "engine">;

function fsyncPath(pathname: string, directory = false): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(pathname, directory ? "r" : "r+");
    fs.fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      !(
        process.platform === "win32" &&
        directory &&
        (code === "EISDIR" || code === "EPERM" || code === "EACCES")
      )
    ) {
      throw error;
    }
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

function invalidManifest(manifestPath: string, cause?: unknown): Error {
  return new Error(
    `Invalid paired state upgrade rollback manifest ${manifestPath}. Preserve it and restore a verified backup before retrying.`,
    { cause },
  );
}

function resolveManifestPath(stateDir: string): string {
  return path.join(stateDir, PAIR_ROLLBACK_MANIFEST_NAME);
}

function resolveInnerManifestPath(backupDir: string): string {
  return path.join(backupDir, PAIR_ROLLBACK_INNER_MANIFEST_NAME);
}

function resolveCommittedPath(backupDir: string): string {
  return path.join(backupDir, PAIR_ROLLBACK_COMMITTED_NAME);
}

function isCommittedRun(backupDir: string): boolean {
  const stat = fs.lstatSync(resolveCommittedPath(backupDir), { throwIfNoEntry: false });
  return Boolean(stat?.isFile() && !stat.isSymbolicLink());
}

function writeCommittedRecord(backupDir: string, runId: string): void {
  const committedPath = resolveCommittedPath(backupDir);
  const committedTmp = `${committedPath}.tmp-${process.pid}`;
  let renamed = false;
  try {
    fs.writeFileSync(committedTmp, `${runId}\n`, { mode: 0o600 });
    fsyncPath(committedTmp);
    fs.renameSync(committedTmp, committedPath);
    renamed = true;
    fsyncPath(backupDir, true);
  } catch (error) {
    fs.rmSync(committedTmp, { force: true });
    if (renamed) {
      try {
        fs.rmSync(committedPath, { force: true });
      } catch {
        // If unlinking the renamed commit marker fails, it stays committed rather than ambiguous.
      }
    }
    throw error;
  }
}

function findInnerManifestPath(resolvedStateDir: string): string | undefined {
  let entries: string[];
  try {
    entries = fs.readdirSync(resolvedStateDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  for (const name of entries) {
    if (!name.startsWith(PAIR_ROLLBACK_DIR_PREFIX)) {
      continue;
    }
    const runId = name.slice(PAIR_ROLLBACK_DIR_PREFIX.length);
    if (!UUID_RE.test(runId)) {
      continue;
    }
    const candidateDir = path.join(resolvedStateDir, name);
    const dirStat = fs.lstatSync(candidateDir, { throwIfNoEntry: false });
    if (!dirStat?.isDirectory() || dirStat.isSymbolicLink()) {
      continue;
    }
    if (isCommittedRun(candidateDir)) {
      continue;
    }
    const inner = resolveInnerManifestPath(candidateDir);
    const innerStat = fs.lstatSync(inner, { throwIfNoEntry: false });
    if (innerStat?.isFile() && !innerStat.isSymbolicLink()) {
      return inner;
    }
  }
  return undefined;
}

function isTopLevelManifestCommitted(resolvedStateDir: string, topLevelPath: string): boolean {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(topLevelPath, "utf8"));
    if (
      parsed &&
      typeof parsed === "object" &&
      "runId" in parsed &&
      typeof parsed.runId === "string" &&
      UUID_RE.test(parsed.runId)
    ) {
      const expectedBackupDir = path.join(
        resolvedStateDir,
        `${PAIR_ROLLBACK_DIR_PREFIX}${parsed.runId}`,
      );
      return isCommittedRun(expectedBackupDir);
    }
  } catch {
    // Unreadable/corrupt top-level manifest must fail closed, not be treated as committed.
  }
  return false;
}

function hasNonEmptySidecar(physicalPath: string, suffix: "-wal" | "-journal"): boolean {
  return (fs.statSync(`${physicalPath}${suffix}`, { throwIfNoEntry: false })?.size ?? 0) > 0;
}

function readPairRollbackManifest(stateDir: string): PairRollbackManifest | undefined {
  const resolvedStateDir = path.resolve(stateDir);
  const topLevelPath = resolveManifestPath(resolvedStateDir);
  const manifestPath =
    fs.existsSync(topLevelPath) && !isTopLevelManifestCommitted(resolvedStateDir, topLevelPath)
      ? topLevelPath
      : findInnerManifestPath(resolvedStateDir);
  if (!manifestPath) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw invalidManifest(manifestPath, error);
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !("v" in parsed) ||
    parsed.v !== 1 ||
    !("runId" in parsed) ||
    typeof parsed.runId !== "string" ||
    !UUID_RE.test(parsed.runId) ||
    !("backupDir" in parsed) ||
    typeof parsed.backupDir !== "string" ||
    !("entries" in parsed) ||
    !Array.isArray(parsed.entries) ||
    parsed.entries.length === 0
  ) {
    throw invalidManifest(manifestPath);
  }
  const expectedBackupDir = path.join(
    resolvedStateDir,
    `${PAIR_ROLLBACK_DIR_PREFIX}${parsed.runId}`,
  );
  if (
    parsed.backupDir !== expectedBackupDir ||
    !isPathInside(resolvedStateDir, expectedBackupDir)
  ) {
    throw invalidManifest(manifestPath);
  }
  const backupDirStat = fs.lstatSync(expectedBackupDir, { throwIfNoEntry: false });
  if (backupDirStat?.isSymbolicLink()) {
    throw invalidManifest(manifestPath);
  }
  if (isCommittedRun(expectedBackupDir)) {
    return undefined;
  }
  const entries: PairRollbackEntry[] = [];
  const seenLive = new Set<string>();
  const seenPhysical = new Set<string>();
  for (const item of parsed.entries) {
    if (
      !item ||
      typeof item !== "object" ||
      !("live" in item) ||
      typeof item.live !== "string" ||
      !path.isAbsolute(item.live) ||
      seenLive.has(item.live) ||
      !("physicalLive" in item) ||
      typeof item.physicalLive !== "string" ||
      !path.isAbsolute(item.physicalLive) ||
      seenPhysical.has(item.physicalLive) ||
      !("backup" in item) ||
      typeof item.backup !== "string" ||
      !path.isAbsolute(item.backup) ||
      !("size" in item) ||
      typeof item.size !== "number" ||
      !Number.isInteger(item.size) ||
      item.size < 0 ||
      !("sha256" in item) ||
      typeof item.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(item.sha256)
    ) {
      throw invalidManifest(manifestPath);
    }
    const backupName = path.basename(item.backup);
    const expectedBackupPath = path.join(expectedBackupDir, backupName);
    if (!BACKUP_FILE_RE.test(backupName) || item.backup !== expectedBackupPath) {
      throw invalidManifest(manifestPath);
    }
    seenLive.add(item.live);
    seenPhysical.add(item.physicalLive);
    entries.push({
      live: item.live,
      physicalLive: item.physicalLive,
      backup: expectedBackupPath,
      size: item.size,
      sha256: item.sha256,
    });
  }
  return {
    v: 1,
    runId: parsed.runId,
    backupDir: expectedBackupDir,
    entries,
  };
}

export function hasPendingNonTrialPairRollback(stateDir: string): boolean {
  const resolvedStateDir = path.resolve(stateDir);
  const topLevelPath = resolveManifestPath(resolvedStateDir);
  if (fs.existsSync(topLevelPath) && !isTopLevelManifestCommitted(resolvedStateDir, topLevelPath)) {
    return true;
  }
  return findInnerManifestPath(resolvedStateDir) !== undefined;
}

export async function captureNonTrialPairRollback(
  stateDir: string,
  targets: readonly PairRollbackTarget[],
): Promise<NonTrialPairRollback | undefined> {
  const resolvedStateDir = path.resolve(stateDir);
  if (hasPendingNonTrialPairRollback(resolvedStateDir)) {
    throw new Error(
      `Cannot capture a new paired upgrade backup while an unsettled paired rollback manifest exists in ${resolvedStateDir}.`,
    );
  }
  const sqliteTargets = targets.filter(
    (target) =>
      target.engine === "sqlite" &&
      (fs.statSync(target.path, { throwIfNoEntry: false })?.size ?? 0) > 0,
  );
  if (sqliteTargets.length < 2) {
    return undefined;
  }
  const runId = randomUUID();
  const backupDir = path.join(resolvedStateDir, `${PAIR_ROLLBACK_DIR_PREFIX}${runId}`);
  const manifestPath = resolveManifestPath(resolvedStateDir);
  const temporary = `${manifestPath}.tmp-${process.pid}`;
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    fs.chmodSync(backupDir, 0o700);
  }
  const entries: PairRollbackEntry[] = [];
  let manifestPublished = false;
  try {
    for (const [index, target] of sqliteTargets.entries()) {
      const physicalLive = fs.realpathSync.native(target.path);
      const backupPath = path.join(backupDir, `${index}-${path.basename(target.path)}`);
      const prepared = await prepareSqliteReadOnlyLocation(target.path, {
        preserveSourceArtifacts: true,
      });
      try {
        const needsOnlineBackup =
          hasNonEmptySidecar(prepared.location, "-wal") ||
          hasNonEmptySidecar(physicalLive, "-wal") ||
          hasNonEmptySidecar(physicalLive, "-journal");
        if (needsOnlineBackup) {
          using db = openNodeSqliteDatabase(prepared.location, { readOnly: true });
          await backupNodeSqliteDatabase(db, backupPath);
        } else {
          await copySqliteFile(
            prepared.location,
            backupPath,
            fs.lstatSync(prepared.location, { bigint: true }),
            { clone: "never" },
          );
        }
        fsyncPath(backupPath);
      } finally {
        await prepared.cleanupAsync();
      }
      const stat = fs.lstatSync(backupPath, { bigint: true });
      const digest = hashPublishedFileSync(backupPath, stat);
      entries.push({
        live: target.path,
        physicalLive,
        backup: backupPath,
        size: Number(stat.size),
        sha256: digest.sha256,
      });
    }
    const manifest: PairRollbackManifest = { v: 1, runId, backupDir, entries };
    const manifestJson = JSON.stringify(manifest);
    const innerManifestPath = resolveInnerManifestPath(backupDir);
    const innerTemporary = `${innerManifestPath}.tmp-${process.pid}`;
    fs.writeFileSync(innerTemporary, manifestJson, { mode: 0o600 });
    fsyncPath(innerTemporary);
    fs.renameSync(innerTemporary, innerManifestPath);
    fsyncPath(backupDir, true);
    fs.writeFileSync(temporary, manifestJson, { mode: 0o600 });
    fsyncPath(temporary);
    fs.renameSync(temporary, manifestPath);
    manifestPublished = true;
    fsyncPath(resolvedStateDir, true);
    return { stateDir: resolvedStateDir, manifestPath, backupDir, manifest };
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    if (manifestPublished) {
      try {
        fs.rmSync(manifestPath, { force: true });
      } catch {
        // Keep backupDir intact if the published manifest could not be removed.
      }
    }
    if (!manifestPublished || !fs.existsSync(manifestPath)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
    throw error;
  }
}

export async function restoreNonTrialPairRollback(
  stateDir: string,
  log: { info: (message: string) => void; warn?: (message: string) => void },
  fallbackRollback?: NonTrialPairRollback,
): Promise<boolean> {
  const resolvedStateDir = path.resolve(stateDir);
  const manifest =
    readPairRollbackManifest(resolvedStateDir) ??
    (fallbackRollback && path.resolve(fallbackRollback.stateDir) === resolvedStateDir
      ? fallbackRollback.manifest
      : undefined);
  if (!manifest) {
    return false;
  }
  for (const entry of manifest.entries) {
    const stat = fs.lstatSync(entry.backup, { throwIfNoEntry: false, bigint: true });
    if (!stat?.isFile() || stat.isSymbolicLink()) {
      throw new Error(
        `Paired upgrade rollback image for ${entry.live} is missing: ${entry.backup}.`,
      );
    }
    if (Number(stat.size) !== entry.size) {
      throw new Error(
        `Paired upgrade rollback image size mismatch for ${entry.live}: expected ${entry.size}, got ${stat.size}.`,
      );
    }
    const digest = hashPublishedFileSync(entry.backup, stat);
    if (digest.sha256 !== entry.sha256) {
      throw new Error(`Paired upgrade rollback image checksum mismatch for ${entry.live}.`);
    }
    const liveStat = fs.lstatSync(entry.live, { throwIfNoEntry: false });
    if (!liveStat) {
      throw new Error(
        `Paired upgrade rollback target ${entry.live} is missing; refusing to restore without a verified destination.`,
      );
    }
    let currentPhysical: string;
    try {
      currentPhysical = fs.realpathSync.native(entry.live);
    } catch (error) {
      throw new Error(
        `Paired upgrade rollback target ${entry.live} is dangling or unreadable; refusing to restore without a verified destination.`,
        { cause: error },
      );
    }
    if (currentPhysical !== entry.physicalLive) {
      throw new Error(
        `Paired upgrade rollback target ${entry.live} now resolves to ${currentPhysical} instead of captured ${entry.physicalLive}.`,
      );
    }
  }
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  const staged: Array<{ entry: PairRollbackEntry; stagedPath: string }> = [];
  try {
    for (const entry of manifest.entries) {
      const stagedPath = `${entry.physicalLive}.pair-restore-staged-${manifest.runId}`;
      fs.rmSync(stagedPath, { force: true });
      await copySqliteFile(entry.backup, stagedPath, fs.lstatSync(entry.backup, { bigint: true }), {
        clone: "never",
      });
      fsyncPath(stagedPath);
      const stagedStat = fs.lstatSync(stagedPath, { bigint: true });
      if (
        !stagedStat.isFile() ||
        Number(stagedStat.size) !== entry.size ||
        hashPublishedFileSync(stagedPath, stagedStat).sha256 !== entry.sha256
      ) {
        throw new Error(`Staged rollback replacement verification failed for ${entry.live}.`);
      }
      staged.push({ entry, stagedPath });
    }
  } catch (error) {
    for (const { stagedPath } of staged) {
      fs.rmSync(stagedPath, { force: true });
    }
    throw error;
  }
  for (const { entry, stagedPath } of staged) {
    retireSqliteDatabaseAdmissionForPath(entry.live);
    if (entry.physicalLive !== entry.live) {
      retireSqliteDatabaseAdmissionForPath(entry.physicalLive);
    }
    fs.renameSync(stagedPath, entry.physicalLive);
    fsyncPath(path.dirname(entry.physicalLive), true);
    for (const suffix of COMPANIONS) {
      fs.rmSync(`${entry.physicalLive}${suffix}`, { force: true });
    }
    fsyncPath(path.dirname(entry.physicalLive), true);
    retireSqliteDatabaseAdmissionForPath(entry.live);
    if (entry.physicalLive !== entry.live) {
      retireSqliteDatabaseAdmissionForPath(entry.physicalLive);
    }
  }
  // Single unambiguous durable commit point for restore: write + fsync <backupDir>/committed
  // BEFORE unlinking manifests so no future start can re-restore over old-runtime writes.
  writeCommittedRecord(manifest.backupDir, manifest.runId);
  try {
    fs.rmSync(resolveManifestPath(resolvedStateDir), { force: true });
    fsyncPath(resolvedStateDir, true);
    fs.rmSync(manifest.backupDir, { recursive: true, force: true });
  } catch (error) {
    log.warn?.(
      `Restored paired upgrade databases, but cleanup of ${manifest.backupDir} failed: ${formatErrorMessage(error)}`,
    );
  }
  log.info(
    `Restored ${manifest.entries.length} pre-upgrade database(s) after an incomplete paired state upgrade.`,
  );
  return true;
}

export function completeNonTrialPairRollback(
  rollback: NonTrialPairRollback | undefined,
  log?: { warn?: (message: string) => void },
): void {
  if (!rollback) {
    return;
  }
  // Single unambiguous durable commit point: write + fsync <backupDir>/committed BEFORE
  // unlinking manifests. Before this succeeds, both manifests and images stay intact for
  // rollback; after it succeeds, no leftover manifest can ever trigger a restore over
  // committed post-upgrade writes.
  writeCommittedRecord(rollback.backupDir, rollback.manifest.runId);
  try {
    fs.rmSync(rollback.manifestPath, { force: true });
    fsyncPath(rollback.stateDir, true);
    fs.rmSync(rollback.backupDir, { recursive: true, force: true });
  } catch (error) {
    log?.warn?.(
      `Paired state upgrade completed, but cleanup of ${rollback.backupDir} failed: ${formatErrorMessage(error)}`,
    );
  }
}

export function formatPairRollbackFailure(migrationError: unknown, restoreError: unknown): Error {
  return new Error(
    `Paired state upgrade failed (${formatErrorMessage(migrationError)}) and automatic rollback also failed (${formatErrorMessage(restoreError)}). Activation stays stopped; preserve the state directory and restore a verified backup.`,
    { cause: migrationError },
  );
}
