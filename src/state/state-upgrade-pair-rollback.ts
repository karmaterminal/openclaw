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
const PAIR_ROLLBACK_DIR_PREFIX = ".upgrade-pair-rollback-";
const COMPANIONS = ["-wal", "-shm", "-journal", ".seal"] as const;

type PairRollbackEntry = {
  readonly live: string;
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
};

function fsyncPath(pathname: string, directory = false): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(pathname, directory ? "r" : "r+");
    fs.fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!(directory && (code === "EISDIR" || code === "EPERM" || code === "EACCES"))) {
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

function hasNonEmptySidecar(physicalPath: string, suffix: "-wal" | "-journal"): boolean {
  return (fs.statSync(`${physicalPath}${suffix}`, { throwIfNoEntry: false })?.size ?? 0) > 0;
}

function readPairRollbackManifest(stateDir: string): PairRollbackManifest | undefined {
  const manifestPath = resolveManifestPath(stateDir);
  if (!fs.existsSync(manifestPath)) {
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
    !parsed.runId ||
    !("backupDir" in parsed) ||
    typeof parsed.backupDir !== "string" ||
    !path.isAbsolute(parsed.backupDir) ||
    !isPathInside(stateDir, parsed.backupDir) ||
    !("entries" in parsed) ||
    !Array.isArray(parsed.entries) ||
    parsed.entries.length === 0
  ) {
    throw invalidManifest(manifestPath);
  }
  const entries: PairRollbackEntry[] = [];
  const seen = new Set<string>();
  for (const item of parsed.entries) {
    if (
      !item ||
      typeof item !== "object" ||
      !("live" in item) ||
      typeof item.live !== "string" ||
      !path.isAbsolute(item.live) ||
      seen.has(item.live) ||
      !("backup" in item) ||
      typeof item.backup !== "string" ||
      !path.isAbsolute(item.backup) ||
      !isPathInside(parsed.backupDir, item.backup) ||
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
    seen.add(item.live);
    entries.push({
      live: item.live,
      backup: item.backup,
      size: item.size,
      sha256: item.sha256,
    });
  }
  return {
    v: 1,
    runId: parsed.runId,
    backupDir: parsed.backupDir,
    entries,
  };
}

export function hasPendingNonTrialPairRollback(stateDir: string): boolean {
  return fs.existsSync(resolveManifestPath(stateDir));
}

export async function captureNonTrialPairRollback(
  stateDir: string,
  targets: readonly DatabaseTarget[],
): Promise<NonTrialPairRollback | undefined> {
  const sqliteTargets = targets.filter(
    (target) =>
      target.engine === "sqlite" &&
      (fs.statSync(target.path, { throwIfNoEntry: false })?.size ?? 0) > 0,
  );
  if (sqliteTargets.length < 2) {
    return undefined;
  }
  const runId = randomUUID();
  const backupDir = path.join(stateDir, `${PAIR_ROLLBACK_DIR_PREFIX}${runId}`);
  const manifestPath = resolveManifestPath(stateDir);
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    fs.chmodSync(backupDir, 0o700);
  }
  const entries: PairRollbackEntry[] = [];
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
        backup: backupPath,
        size: Number(stat.size),
        sha256: digest.sha256,
      });
    }
    fsyncPath(backupDir, true);
    const manifest: PairRollbackManifest = { v: 1, runId, backupDir, entries };
    const temporary = `${manifestPath}.tmp-${process.pid}`;
    fs.writeFileSync(temporary, JSON.stringify(manifest), { mode: 0o600 });
    fsyncPath(temporary);
    fs.renameSync(temporary, manifestPath);
    fsyncPath(stateDir, true);
    return { stateDir, manifestPath, backupDir };
  } catch (error) {
    fs.rmSync(backupDir, { recursive: true, force: true });
    throw error;
  }
}

export async function restoreNonTrialPairRollback(
  stateDir: string,
  log: { info: (message: string) => void; warn?: (message: string) => void },
): Promise<boolean> {
  const manifest = readPairRollbackManifest(stateDir);
  if (!manifest) {
    return false;
  }
  for (const entry of manifest.entries) {
    const stat = fs.lstatSync(entry.backup, { throwIfNoEntry: false, bigint: true });
    if (!stat?.isFile()) {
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
  }
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  for (const entry of manifest.entries) {
    const physicalLive = fs.existsSync(entry.live)
      ? fs.realpathSync.native(entry.live)
      : entry.live;
    retireSqliteDatabaseAdmissionForPath(entry.live);
    if (physicalLive !== entry.live) {
      retireSqliteDatabaseAdmissionForPath(physicalLive);
    }
    for (const suffix of COMPANIONS) {
      fs.rmSync(`${physicalLive}${suffix}`, { force: true });
    }
    const temporary = `${physicalLive}.pair-restore-tmp-${process.pid}`;
    fs.rmSync(temporary, { force: true });
    try {
      await copySqliteFile(entry.backup, temporary, fs.lstatSync(entry.backup, { bigint: true }), {
        clone: "never",
      });
      fsyncPath(temporary);
      fs.renameSync(temporary, physicalLive);
      fsyncPath(path.dirname(physicalLive), true);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      throw error;
    }
    retireSqliteDatabaseAdmissionForPath(entry.live);
    if (physicalLive !== entry.live) {
      retireSqliteDatabaseAdmissionForPath(physicalLive);
    }
  }
  fs.rmSync(resolveManifestPath(stateDir), { force: true });
  fsyncPath(stateDir, true);
  fs.rmSync(manifest.backupDir, { recursive: true, force: true });
  log.info(
    `Restored ${manifest.entries.length} pre-upgrade database(s) after an incomplete paired state upgrade.`,
  );
  return true;
}

export function completeNonTrialPairRollback(rollback: NonTrialPairRollback | undefined): void {
  if (!rollback) {
    return;
  }
  fs.rmSync(rollback.manifestPath, { force: true });
  fsyncPath(rollback.stateDir, true);
  fs.rmSync(rollback.backupDir, { recursive: true, force: true });
}

export function formatPairRollbackFailure(migrationError: unknown, restoreError: unknown): Error {
  return new Error(
    `Paired state upgrade failed (${formatErrorMessage(migrationError)}) and automatic rollback also failed (${formatErrorMessage(restoreError)}). Activation stays stopped; preserve the state directory and restore a verified backup.`,
    { cause: migrationError },
  );
}
