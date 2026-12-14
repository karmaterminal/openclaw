import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hasErrnoCode } from "../infra/errno.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  acquireSqliteInodeExclusiveOpenGate,
  acquireStateDirPairBoundaryExclusive,
  acquireStateDirPairBoundaryShared,
  assertSqliteInodesNotFencedInProcess,
  getCurrentSqliteOpenGateProcessInstanceId,
  listPendingSqliteInodeOpenGateReleaseKeys,
  openNodeSqliteDatabase,
  PAIR_ROLLBACK_STATE_DIR_RESTORING_NAME,
  resolveExistingSqliteFileUri,
  resolveImmutableSqliteFileUri,
  retryPendingSqliteInodeOpenGateReleases,
} from "../infra/node-sqlite.js";
import { isPathInside } from "../infra/path-guards.js";
import { backupNodeSqliteDatabase } from "../infra/sqlite-backup.js";
import { retireSqliteDatabaseAdmissionForPath } from "../infra/sqlite-database-admission.js";
import { copySqliteFile } from "../infra/sqlite-file-copy.js";
import { assertSqliteIntegrity } from "../infra/sqlite-integrity.js";
import { hashPublishedFileSync } from "../infra/sqlite-snapshot-file.js";
import { prepareSqliteReadOnlyLocation } from "../infra/sqlite-snapshot-source.js";
import { setSqliteExclusiveLockingMode } from "../infra/sqlite-snapshot.js";
import { beginSqliteExclusiveTransaction } from "../infra/sqlite-staging-token.js";
import { truncateSqliteWal } from "../infra/sqlite-wal-checkpoint.js";
import { closeOpenClawAgentDatabasesAsync } from "./openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseByPathAsync } from "./openclaw-state-db-cache.js";
import type { DatabaseTarget } from "./state-upgrade-databases.js";

const PAIR_ROLLBACK_MANIFEST_NAME = ".upgrade-pair-rollback.json";
const PAIR_ROLLBACK_INNER_MANIFEST_NAME = "manifest.json";
const PAIR_ROLLBACK_COMMITTING_NAME = "committing";
const PAIR_ROLLBACK_COMMITTED_NAME = "committed";
const PAIR_ROLLBACK_COMMIT_VERIFIED_NAME = "commit-verified";
const PAIR_ROLLBACK_SEAL_VERIFIED_NAME = "seal-verified";
const PAIR_ROLLBACK_COMMIT_REJECTED_NAME = "commit-rejected";
const PAIR_ROLLBACK_RESTORING_NAME = "restoring";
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
  readonly ownerProcessInstanceId?: string;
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
    if (
      !(
        process.platform === "win32" &&
        directory &&
        (hasErrnoCode(error, "EISDIR") ||
          hasErrnoCode(error, "EPERM") ||
          hasErrnoCode(error, "EACCES"))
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

function resolveCommittingPath(backupDir: string): string {
  return path.join(backupDir, PAIR_ROLLBACK_COMMITTING_NAME);
}

function resolveCommittedPath(backupDir: string): string {
  return path.join(backupDir, PAIR_ROLLBACK_COMMITTED_NAME);
}

function resolveCommitVerifiedPath(backupDir: string): string {
  return path.join(backupDir, PAIR_ROLLBACK_COMMIT_VERIFIED_NAME);
}

function resolveSealVerifiedPath(backupDir: string): string {
  return path.join(backupDir, PAIR_ROLLBACK_SEAL_VERIFIED_NAME);
}

function resolveCommitRejectedPath(backupDir: string): string {
  return path.join(backupDir, PAIR_ROLLBACK_COMMIT_REJECTED_NAME);
}

function resolveRestoringPath(backupDir: string): string {
  return path.join(backupDir, PAIR_ROLLBACK_RESTORING_NAME);
}

function resolveStateDirRestoringPath(stateDir: string): string {
  return path.join(stateDir, PAIR_ROLLBACK_STATE_DIR_RESTORING_NAME);
}

/**
 * Additional Linux refusal check (never proof of absence by itself — OS-kernel
 * `acquireStateDirPairBoundaryExclusive` is the primary cross-process exclusion boundary).
 * Refuses if `/proc` or `/proc/self/fd` or a same-UID process's `/proc/<pid>/fd` is
 * unreadable (unknown custody) OR if any other live OS process holds an open descriptor to
 * any target database or its `-wal`/`-shm`/`-journal` sidecars.
 */
function assertNoOtherProcessHoldsTargetInodes(entries: readonly PairRollbackEntry[]): void {
  if (process.platform !== "linux") {
    return;
  }
  try {
    fs.readdirSync("/proc/self/fd");
  } catch (error) {
    throw new Error(
      `Cannot inspect /proc/self/fd; process custody is unknown, refusing paired restore.`,
      { cause: error },
    );
  }
  let procEntries: string[];
  try {
    procEntries = fs.readdirSync("/proc");
  } catch (error) {
    throw new Error(`Cannot inspect /proc; process custody is unknown, refusing paired restore.`, {
      cause: error,
    });
  }
  const targetKeys = new Map<string, string>();
  for (const entry of entries) {
    for (const candidate of [
      entry.physicalLive,
      `${entry.physicalLive}-wal`,
      `${entry.physicalLive}-shm`,
      `${entry.physicalLive}-journal`,
    ]) {
      const st = fs.statSync(candidate, { bigint: true, throwIfNoEntry: false });
      if (st) {
        targetKeys.set(`${st.dev}:${st.ino}`, candidate);
      }
    }
  }
  if (targetKeys.size === 0) {
    return;
  }
  const selfPid = String(process.pid);
  const selfUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  for (const pidStr of procEntries) {
    if (pidStr === selfPid || !/^\d+$/u.test(pidStr)) {
      continue;
    }
    const pidDir = path.join("/proc", pidStr);
    const pidStat = fs.statSync(pidDir, { throwIfNoEntry: false });
    if (!pidStat) {
      continue;
    }
    if (selfUid !== undefined && pidStat.uid !== selfUid) {
      continue;
    }
    const fdDir = path.join(pidDir, "fd");
    const fdDirStat = fs.statSync(fdDir, { throwIfNoEntry: false });
    if (!fdDirStat || (selfUid !== undefined && fdDirStat.uid !== selfUid)) {
      continue;
    }
    let fdNames: string[];
    try {
      fdNames = fs.readdirSync(fdDir);
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ESRCH")) {
        continue;
      }
      throw new Error(
        `Cannot inspect ${fdDir} for same-UID process ${pidStr}; refusing paired restore while process custody is unknown.`,
        { cause: error },
      );
    }
    for (const fdName of fdNames) {
      let fdStat: fs.BigIntStats | undefined;
      try {
        fdStat = fs.statSync(path.join(fdDir, fdName), {
          bigint: true,
          throwIfNoEntry: false,
        });
      } catch {
        continue;
      }
      if (!fdStat) {
        continue;
      }
      const matchedPath = targetKeys.get(`${fdStat.dev}:${fdStat.ino}`);
      if (matchedPath) {
        throw new Error(
          `Refusing paired restore: live OS process pid=${pidStr} still holds an open descriptor to ${matchedPath}. Stop that process before running attended recovery.`,
        );
      }
    }
  }
}

async function closeStateDirScopedDatabaseHandlesAsync(
  resolvedStateDir: string,
  entries: readonly PairRollbackEntry[],
): Promise<void> {
  await closeOpenClawAgentDatabasesAsync(resolvedStateDir);
  await closeOpenClawStateDatabaseByPathAsync(
    path.join(resolvedStateDir, "state", "openclaw.sqlite"),
  );
  for (const entry of entries) {
    await closeOpenClawStateDatabaseByPathAsync(entry.live);
    if (entry.physicalLive !== entry.live) {
      await closeOpenClawStateDatabaseByPathAsync(entry.physicalLive);
    }
  }
}

type MarkerKind = "absent" | "regular" | "malformed";

function classifyMarkerPath(pathname: string): MarkerKind {
  const stat = fs.lstatSync(pathname, { throwIfNoEntry: false });
  if (!stat) {
    return "absent";
  }
  return stat.isFile() && !stat.isSymbolicLink() ? "regular" : "malformed";
}

function hasRegularFile(pathname: string): boolean {
  return classifyMarkerPath(pathname) === "regular";
}

const PAIR_ROLLBACK_SETTLED_NAME = "settled";
const MANUAL_OFFLINE_RECOVERY_DOC =
  "docs/cli/doctor/sqlite-maintenance.md#ambiguous-paired-upgrade-recovery";

function resolveSettledPath(backupDir: string): string {
  return path.join(backupDir, PAIR_ROLLBACK_SETTLED_NAME);
}

/**
 * Prove that the OS process incarnation recorded in `ownerProcessInstanceId` (`<pid>-<startTicks>`)
 * has exited before allowing sealed settlement from a different process.
 * - Missing/malformed owner incarnation -> unprovable -> refuse (HOLD).
 * - Same process incarnation -> allow only if no in-process open-gate/mutex remains (checked separately).
 * - Different process incarnation -> require Linux kernel proof via `/proc/<pid>/stat` (mismatched
 *   startTicks or Z/X state) OR (`ENOENT`/`ESRCH` corroborated by `process.kill(pid, 0) === ESRCH`,
 *   preventing hidepid=2 false negatives). Live or unprovable -> refuse (HOLD).
 */
function assertOwnerProcessExitedForSealedCleanup(
  ownerProcessInstanceId: string | undefined,
  backupDir: string,
): void {
  if (!ownerProcessInstanceId) {
    throw new Error(
      `HOLD: Sealed paired upgrade in ${backupDir} has no recorded owner process incarnation; cannot prove owning process exited. Backups and manifests preserved.`,
    );
  }
  const currentInstanceId = getCurrentSqliteOpenGateProcessInstanceId();
  if (ownerProcessInstanceId === currentInstanceId) {
    return;
  }
  const dashIdx = ownerProcessInstanceId.indexOf("-");
  const pidStr = dashIdx > 0 ? ownerProcessInstanceId.slice(0, dashIdx) : "";
  const ownerStartTicks = dashIdx > 0 ? ownerProcessInstanceId.slice(dashIdx + 1) : "";
  if (!/^\d+$/u.test(pidStr) || !/^\d+$/u.test(ownerStartTicks)) {
    throw new Error(
      `HOLD: Sealed paired upgrade in ${backupDir} has malformed owner process incarnation (${ownerProcessInstanceId}); cannot prove owning process exited. Backups and manifests preserved.`,
    );
  }
  const ownerPid = Number(pidStr);
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
    throw new Error(
      `HOLD: Sealed paired upgrade in ${backupDir} has invalid owner PID (${pidStr}); cannot prove owning process exited. Backups and manifests preserved.`,
    );
  }
  try {
    fs.readFileSync("/proc/self/stat", "utf8");
  } catch (error) {
    throw new Error(
      `HOLD: Cannot read /proc/self/stat to verify whether owning process ${ownerProcessInstanceId} exited for ${backupDir}. Backups and manifests preserved.`,
      { cause: error },
    );
  }
  try {
    const statText = fs.readFileSync(`/proc/${ownerPid}/stat`, "utf8");
    const closeParen = statText.lastIndexOf(")");
    const fields =
      closeParen >= 0
        ? statText
            .slice(closeParen + 2)
            .trim()
            .split(/\s+/u)
        : [];
    const state = fields[0];
    const startTicks = fields[19];
    if (!startTicks || !/^\d+$/u.test(startTicks)) {
      throw new Error(
        `HOLD: Cannot parse /proc/${ownerPid}/stat for owning process ${ownerProcessInstanceId} (${backupDir}). Backups and manifests preserved.`,
      );
    }
    if (startTicks !== ownerStartTicks || state === "Z" || state === "X") {
      return;
    }
    throw new Error(
      `HOLD: Refusing sealed settlement in ${backupDir}: owning process ${ownerProcessInstanceId} is still alive. Stop the owning process before settling recovery evidence.`,
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("HOLD:")) {
      throw error;
    }
    if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ESRCH")) {
      // Corroborate with process.kill(ownerPid, 0) === ESRCH so hidepid=2 cannot mask a live PID.
      try {
        process.kill(ownerPid, 0);
        throw new Error(
          `HOLD: Refusing sealed settlement in ${backupDir}: owning process ${ownerProcessInstanceId} is still alive (kill(0) succeeded despite hidden /proc entry). Backups and manifests preserved.`,
          { cause: error },
        );
      } catch (killErr) {
        if (killErr instanceof Error && killErr.message.startsWith("HOLD:")) {
          throw killErr;
        }
        if (hasErrnoCode(killErr, "ESRCH")) {
          return;
        }
        throw new Error(
          `HOLD: Refusing sealed settlement in ${backupDir}: cannot prove owning process ${ownerProcessInstanceId} exited (${formatErrorMessage(killErr)}). Backups and manifests preserved.`,
          { cause: killErr },
        );
      }
    }
    throw new Error(
      `HOLD: Refusing sealed settlement in ${backupDir}: cannot inspect owning process ${ownerProcessInstanceId} (${formatErrorMessage(error)}). Backups and manifests preserved.`,
      { cause: error },
    );
  }
}

function findDamagedMarkerReason(
  backupDir: string,
  expectedManifestId: string,
  resolvedStateDir?: string,
): string | undefined {
  const allNames = [
    PAIR_ROLLBACK_COMMITTING_NAME,
    PAIR_ROLLBACK_COMMITTED_NAME,
    PAIR_ROLLBACK_COMMIT_VERIFIED_NAME,
    PAIR_ROLLBACK_SEAL_VERIFIED_NAME,
    PAIR_ROLLBACK_COMMIT_REJECTED_NAME,
    PAIR_ROLLBACK_RESTORING_NAME,
  ] as const;
  for (const name of allNames) {
    if (classifyMarkerPath(path.join(backupDir, name)) === "malformed") {
      return `marker ${name} is present but not a regular file`;
    }
  }
  const manifestIdMarkers = [
    PAIR_ROLLBACK_COMMITTING_NAME,
    PAIR_ROLLBACK_COMMIT_REJECTED_NAME,
    PAIR_ROLLBACK_RESTORING_NAME,
  ] as const;
  for (const name of manifestIdMarkers) {
    const markerPath = path.join(backupDir, name);
    if (classifyMarkerPath(markerPath) !== "regular") {
      continue;
    }
    let content: string;
    try {
      content = fs.readFileSync(markerPath, "utf8").trim();
    } catch {
      return `marker ${name} is unreadable`;
    }
    if (content !== expectedManifestId) {
      return `marker ${name} runId (${content || "empty"}) does not match manifest runId ${expectedManifestId}`;
    }
  }
  if (resolvedStateDir) {
    const rootRestoring = resolveStateDirRestoringPath(resolvedStateDir);
    const rootKind = classifyMarkerPath(rootRestoring);
    if (rootKind === "malformed") {
      return `root marker ${PAIR_ROLLBACK_STATE_DIR_RESTORING_NAME} is present but not a regular file`;
    }
    if (rootKind === "regular") {
      let content: string;
      try {
        content = fs.readFileSync(rootRestoring, "utf8").trim();
      } catch {
        return `root marker ${PAIR_ROLLBACK_STATE_DIR_RESTORING_NAME} is unreadable`;
      }
      if (content !== expectedManifestId) {
        return `root marker ${PAIR_ROLLBACK_STATE_DIR_RESTORING_NAME} runId (${content || "empty"}) does not match manifest runId ${expectedManifestId}`;
      }
    }
  }
  return undefined;
}

function committedRecordsAgree(a: CommittedRecord, b: CommittedRecord): boolean {
  return computeCommittedPayloadSha256(a) === computeCommittedPayloadSha256(b);
}

type CommittedRecordEntry = {
  readonly physicalLive: string;
  readonly backupSha256: string;
  readonly liveDev: string;
  readonly liveIno: string;
  readonly liveSize: number;
  readonly liveSha256: string;
};

type CommittedRecord = {
  readonly v: 1;
  readonly runId: string;
  readonly entries: readonly CommittedRecordEntry[];
  readonly dirSynced?: boolean;
  readonly payloadSha256?: string;
};

function computeCommittedPayloadSha256(payload: {
  readonly v: 1;
  readonly runId: string;
  readonly entries: readonly CommittedRecordEntry[];
}): string {
  return createHash("sha256")
    .update(JSON.stringify({ v: payload.v, runId: payload.runId, entries: payload.entries }))
    .digest("hex");
}

function readVerifiedCommittedRecord(
  backupDir: string,
  expectedManifestId: string,
  expectedEntries?: readonly PairRollbackEntry[],
  markerPath: string = resolveCommittedPath(backupDir),
  options?: { requireDirSynced?: boolean },
): CommittedRecord | undefined {
  if (!hasRegularFile(markerPath)) {
    return undefined;
  }
  let rawText: string;
  let parsed: unknown;
  try {
    rawText = fs.readFileSync(markerPath, "utf8");
    parsed = JSON.parse(rawText);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || !("v" in parsed) || parsed.v !== 1) {
    return undefined;
  }
  const actualId = "runId" in parsed && typeof parsed.runId === "string" ? parsed.runId : undefined;
  if (
    actualId !== expectedManifestId ||
    !("entries" in parsed) ||
    !Array.isArray(parsed.entries) ||
    parsed.entries.length === 0
  ) {
    return undefined;
  }
  let parsedPayloadSha256: string | undefined;
  if (options?.requireDirSynced) {
    if (!("dirSynced" in parsed) || parsed.dirSynced !== true) {
      return undefined;
    }
    if (
      !("payloadSha256" in parsed) ||
      typeof parsed.payloadSha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(parsed.payloadSha256)
    ) {
      return undefined;
    }
    parsedPayloadSha256 = parsed.payloadSha256;
  }
  const entries: CommittedRecordEntry[] = [];
  for (const item of parsed.entries) {
    if (
      !item ||
      typeof item !== "object" ||
      !("physicalLive" in item) ||
      typeof item.physicalLive !== "string" ||
      !path.isAbsolute(item.physicalLive) ||
      !("backupSha256" in item) ||
      typeof item.backupSha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(item.backupSha256) ||
      !("liveDev" in item) ||
      typeof item.liveDev !== "string" ||
      !/^\d+$/u.test(item.liveDev) ||
      !("liveIno" in item) ||
      typeof item.liveIno !== "string" ||
      !/^\d+$/u.test(item.liveIno) ||
      !("liveSize" in item) ||
      typeof item.liveSize !== "number" ||
      !Number.isInteger(item.liveSize) ||
      item.liveSize < 0 ||
      !("liveSha256" in item) ||
      typeof item.liveSha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(item.liveSha256)
    ) {
      return undefined;
    }
    entries.push({
      physicalLive: item.physicalLive,
      backupSha256: item.backupSha256,
      liveDev: item.liveDev,
      liveIno: item.liveIno,
      liveSize: item.liveSize,
      liveSha256: item.liveSha256,
    });
  }
  if (expectedEntries) {
    if (entries.length !== expectedEntries.length) {
      return undefined;
    }
    for (let i = 0; i < expectedEntries.length; i += 1) {
      if (
        entries[i]!.physicalLive !== expectedEntries[i]!.physicalLive ||
        entries[i]!.backupSha256 !== expectedEntries[i]!.sha256
      ) {
        return undefined;
      }
    }
  }
  if (options?.requireDirSynced) {
    const expectedSha = computeCommittedPayloadSha256({
      v: 1,
      runId: expectedManifestId,
      entries,
    });
    if (parsedPayloadSha256 !== expectedSha) {
      return undefined;
    }
    const expectedCanonical = JSON.stringify({
      v: 1,
      runId: expectedManifestId,
      entries,
      dirSynced: true,
      payloadSha256: expectedSha,
    });
    if (rawText !== expectedCanonical) {
      return undefined;
    }
  }
  return { v: 1, runId: expectedManifestId, entries };
}

/** `committing` present without a verified `committed` record means commit durability was never proven. */
function isAmbiguousCommitRun(backupDir: string): boolean {
  return hasRegularFile(resolveCommittingPath(backupDir));
}

function hashFileDescriptorSync(fd: number): { size: number; sha256: string } {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let offset = 0;
  for (;;) {
    const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, offset);
    if (bytesRead === 0) {
      break;
    }
    hash.update(chunk.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return { size: offset, sha256: hash.digest("hex") };
}

function hashLiveFileSync(pathname: string): { size: number; sha256: string } {
  const fd = fs.openSync(pathname, "r");
  try {
    return hashFileDescriptorSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Restart durability contract (separate from the 3b pathname-swap observation residual):
 * - Trusts ONLY pair-bound `committed` + `commit-verified` + `seal-verified` (with exact
 *   canonical serialized bytes, `dirSynced: true`, `payloadSha256`, and `commit-rejected` absent)
 *   to distinguish an interrupted commit from an in-progress migration that must roll back.
 * - Never trusts marker presence alone to delete recovery images: before deleting images on
 *   restart, re-establishes live destination `(dev, ino)` identity, independently verifies both
 *   live DBs via `PRAGMA quick_check(1) === "ok"` (plus 0-byte WAL and exact post-commit
 *   `liveSize` + `liveSha256` whenever `committing` is still present, i.e., before post-commit
 *   runtime writes could begin), and runs fresh `fsync` on every live DB, its parent dir, and
 *   `manifest.backupDir`.
 * - HOLDs (preserving manifest and 2/2 SHA-256-intact recovery images) on any missing/mismatched
 *   marker, `commit-rejected`, destination identity mismatch, content/integrity mismatch, or
 *   restart `fsync` EIO.
 */
function verifyCommittedLiveDatabasePair(
  entries: readonly CommittedRecordEntry[],
  options: { requireExactCommittedBytes: boolean },
  exclusiveBoundaryToken?: symbol,
): void {
  for (const entry of entries) {
    const walBytes = fs.statSync(`${entry.physicalLive}-wal`, { throwIfNoEntry: false })?.size ?? 0;
    if (options.requireExactCommittedBytes) {
      if (walBytes > 0) {
        throw new Error(
          `Committed live database ${entry.physicalLive} has unexpected non-empty WAL (${walBytes} bytes) during restart verification. Refusing image deletion.`,
        );
      }
      const actual = hashLiveFileSync(entry.physicalLive);
      if (actual.size !== entry.liveSize || actual.sha256 !== entry.liveSha256) {
        throw new Error(
          `Committed live database ${entry.physicalLive} content mismatch on restart (expected size=${entry.liveSize} sha256=${entry.liveSha256}, got size=${actual.size} sha256=${actual.sha256}). Refusing image deletion.`,
        );
      }
    }
    const readLocation =
      walBytes === 0 ? resolveImmutableSqliteFileUri(entry.physicalLive) : entry.physicalLive;
    const db = openNodeSqliteDatabase(
      readLocation,
      { readOnly: true },
      undefined,
      undefined,
      exclusiveBoundaryToken,
    );
    try {
      assertSqliteIntegrity(db, entry.physicalLive, { check: "quick" });
    } finally {
      db.close();
    }
  }
}

function writeAllSync(fd: number, bytes: Buffer, pathname: string): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);
    if (written <= 0) {
      throw new Error(`Short write on ${pathname}: wrote ${offset} of ${bytes.length} bytes.`);
    }
    offset += written;
  }
  const stat = fs.fstatSync(fd);
  if (stat.size !== bytes.length) {
    throw new Error(
      `Length mismatch after write on ${pathname}: expected ${bytes.length} bytes, got ${stat.size}.`,
    );
  }
}

function writeDurableMarker(backupDir: string, pathname: string, content: string): void {
  const tmp = `${pathname}.tmp-${process.pid}`;
  const bytes = Buffer.from(content, "utf8");
  try {
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      writeAllSync(fd, bytes, tmp);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, pathname);
    fsyncPath(backupDir, true);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

function formatProcLocksDeviceInode(identity: { dev: bigint; ino: bigint }): string {
  const major = Number(((identity.dev >> 8n) & 0xfffn) | ((identity.dev >> 32n) & ~0xfffn));
  const minor = Number((identity.dev & 0xffn) | ((identity.dev >> 12n) & ~0xffn));
  return `${major.toString(16).padStart(2, "0")}:${minor.toString(16).padStart(2, "0")}:${identity.ino.toString(10)}`;
}

function hasSqliteExclusiveProcLock(
  identity: { dev: bigint; ino: bigint },
  sqliteFdName: string,
): boolean {
  if (process.platform !== "linux") {
    throw new Error(
      `Cannot verify SQLite exclusive lock ownership via /proc/self/fdinfo on ${process.platform}. Refusing commit with recovery images preserved.`,
    );
  }
  // Read `/proc/self/fdinfo/<sqliteFd>` rather than the global `/proc/locks` seq_file:
  // fdinfo is ~150 bytes (single read(2), immune to Linux's `/proc/locks` seq_file
  // positional cursor-shift race under concurrent host lock churn) AND binds the lock
  // directly to SQLite's own file descriptor.
  const fdinfoPath = `/proc/self/fdinfo/${sqliteFdName}`;
  let content: string;
  try {
    content = fs.readFileSync(fdinfoPath, "utf8");
  } catch (error) {
    throw new Error(
      `Cannot read ${fdinfoPath} to verify SQLite exclusive lock ownership: ${String(error)}. Refusing commit with recovery images preserved.`,
      { cause: error },
    );
  }
  const targetId = formatProcLocksDeviceInode(identity);
  const pidText = String(process.pid);
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("lock:")) {
      continue;
    }
    const parts = trimmed.slice("lock:".length).trim().split(/\s+/u);
    if (
      parts[1] === "POSIX" &&
      parts[3] === "WRITE" &&
      parts[4] === pidText &&
      parts[5] === targetId &&
      (parts[6] === "1073741826" || parts[6] === "1073741824") &&
      parts[7] === "1073742335"
    ) {
      return true;
    }
  }
  return false;
}

function checkpointAndAcquireWriterLock(
  db: ReturnType<typeof openNodeSqliteDatabase>,
  physicalLive: string,
  expected: { dev: bigint; ino: bigint },
  sqliteFdName: string,
): void {
  const walPath = `${physicalLive}-wal`;
  if (hasSqliteExclusiveProcLock(expected, sqliteFdName)) {
    throw new Error(
      `Unexpected pre-existing SQLite exclusive lock held by pid ${process.pid} on ${physicalLive} (dev=${expected.dev}, ino=${expected.ino}). Refusing commit with recovery images preserved.`,
    );
  }
  // Prove THIS specific DatabaseSync instance owns the verified inode by acquiring
  // SQLite's POSIX EXCLUSIVE lock (0x40000002..0x400001ff WAL / 0x40000000..0x400001ff
  // rollback-journal, excluding both writers and rollback-journal readers) and verifying
  // `/proc/self/fdinfo/<sqliteFd>` on (expected.dev, expected.ino) BEFORE any checkpoint.
  setSqliteExclusiveLockingMode(db);
  beginSqliteExclusiveTransaction(db);
  if (!hasSqliteExclusiveProcLock(expected, sqliteFdName)) {
    throw new Error(
      `SQLite handle failed kernel /proc/self/fdinfo ownership proof for ${physicalLive} (expected exclusive POSIX WRITE lock on dev=${expected.dev}, ino=${expected.ino}). Refusing commit with recovery images preserved.`,
    );
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // ROLLBACK ends the transaction while EXCLUSIVE locking mode keeps
    // the kernel exclusive lock held continuously across wal_checkpoint(TRUNCATE).
    if (db.isTransaction) {
      db.exec("ROLLBACK;");
    }
    if ((fs.statSync(walPath, { throwIfNoEntry: false })?.size ?? 0) > 0) {
      truncateSqliteWal(db, physicalLive);
      const remainingWalBytes = fs.statSync(walPath, { throwIfNoEntry: false })?.size ?? 0;
      if (remainingWalBytes !== 0) {
        throw new Error(
          `Cannot durably checkpoint ${physicalLive} before committing paired upgrade (walBytes=${remainingWalBytes}).`,
        );
      }
    }
    beginSqliteExclusiveTransaction(db);
    if (!hasSqliteExclusiveProcLock(expected, sqliteFdName)) {
      throw new Error(
        `SQLite handle lost kernel /proc/self/fdinfo exclusive lock on ${physicalLive} after checkpoint.`,
      );
    }
    const walAfterLock = fs.statSync(walPath, { throwIfNoEntry: false })?.size ?? 0;
    if (walAfterLock === 0) {
      return;
    }
    db.exec("ROLLBACK;");
  }
  throw new Error(
    `Concurrent SQLite writer appended WAL frames to ${physicalLive} while acquiring pair-wide commit fence.`,
  );
}

type OpenRegularFdEntry = {
  name: string;
  dev: bigint;
  ino: bigint;
  key: string;
  linkTarget: string;
};

function snapshotProcessRegularFds(): Map<string, OpenRegularFdEntry> {
  if (process.platform !== "linux") {
    throw new Error(
      `Cannot verify SQLite's open file descriptor identity on ${process.platform} (/proc/self/fd is unavailable). Refusing commit with recovery images preserved.`,
    );
  }
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc/self/fd");
  } catch (error) {
    throw new Error(
      `Cannot enumerate /proc/self/fd to verify SQLite's open file descriptor identity: ${String(error)}. Refusing commit with recovery images preserved.`,
      { cause: error },
    );
  }
  const map = new Map<string, OpenRegularFdEntry>();
  for (const name of entries) {
    if (!/^\d+$/u.test(name)) {
      continue;
    }
    const procPath = `/proc/self/fd/${name}`;
    try {
      const target = fs.readlinkSync(procPath);
      if (target.endsWith("/.openclaw-pair-boundary.sqlite")) {
        continue;
      }
    } catch {
      // Ignore readlink race on transiently closed descriptors.
    }
    let stat: fs.BigIntStats;
    try {
      stat = fs.statSync(procPath, { bigint: true });
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        continue;
      }
      throw new Error(
        `Failed to inspect ${procPath} while verifying SQLite handle identity: ${String(error)}.`,
        { cause: error },
      );
    }
    if (!stat.isFile()) {
      continue;
    }
    let linkTarget: string;
    try {
      linkTarget = fs.readlinkSync(procPath);
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        continue;
      }
      throw new Error(
        `Failed to readlink ${procPath} while verifying SQLite handle identity: ${String(error)}.`,
        { cause: error },
      );
    }
    map.set(name, {
      name,
      dev: stat.dev,
      ino: stat.ino,
      key: `${stat.dev}:${stat.ino}`,
      linkTarget,
    });
  }
  return map;
}

function isExactSqliteSidecarLink(physicalLive: string, linkTarget: string): boolean {
  return (
    linkTarget === `${physicalLive}-wal` ||
    linkTarget === `${physicalLive}-shm` ||
    linkTarget === `${physicalLive}-journal`
  );
}

const SQLITE_HEADER_MAGIC = Buffer.from("SQLite format 3\0", "utf8");

function isSqliteDatabaseFileDescriptor(fdName: string): boolean {
  const fd = Number(fdName);
  if (!Number.isInteger(fd) || fd < 0) {
    return false;
  }
  // Use positional pread(2) on the already-open descriptor instead of opening and closing
  // a new descriptor on `/proc/self/fd/<fd>`: on Linux, closing any descriptor to an inode
  // releases all traditional POSIX fcntl record locks the process holds on that inode.
  try {
    const header = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, header, 0, 16, 0);
    return bytesRead === 16 && header.equals(SQLITE_HEADER_MAGIC);
  } catch {
    return false;
  }
}

function openVerifiedSqliteHandle(
  physicalLive: string,
  expected: { dev: bigint; ino: bigint },
  retainedFds: number[],
  exclusiveOpenGateToken: symbol,
  exclusiveBoundaryToken?: symbol,
): { db: ReturnType<typeof openNodeSqliteDatabase>; fd: number; sqliteFdName: string } {
  const fdsBefore = snapshotProcessRegularFds();
  const db = openNodeSqliteDatabase(
    resolveExistingSqliteFileUri(physicalLive),
    undefined,
    undefined,
    exclusiveOpenGateToken,
    exclusiveBoundaryToken,
  );
  // Zero-SQL handle check BEFORE any writable statement runs: if this DatabaseSync
  // resolved to a different path than physicalLive, close immediately so SQLite
  // never enters WAL recovery or checkpoints a wrong database on close.
  const openedLocation = typeof db.location === "function" ? db.location() : undefined;
  let resolvedOpenedLocation: string | undefined;
  if (openedLocation) {
    try {
      resolvedOpenedLocation = fs.realpathSync.native(openedLocation);
    } catch {
      resolvedOpenedLocation = undefined;
    }
  }
  if (!resolvedOpenedLocation || resolvedOpenedLocation !== physicalLive) {
    try {
      db.close();
    } catch {
      // Preserve primary verification error.
    }
    throw new Error(
      `SQLite handle location mismatch for ${physicalLive} (opened ${openedLocation ?? "<unknown>"}). Refusing commit with recovery images preserved.`,
    );
  }
  let fdsAfter: Map<string, OpenRegularFdEntry>;
  try {
    fdsAfter = snapshotProcessRegularFds();
  } catch (error) {
    try {
      db.close();
    } catch {
      // Preserve primary verification error.
    }
    throw error;
  }
  const newMainFds: OpenRegularFdEntry[] = [];
  for (const [name, afterEntry] of fdsAfter) {
    const beforeEntry = fdsBefore.get(name);
    if (beforeEntry && beforeEntry.key === afterEntry.key) {
      continue;
    }
    if (isExactSqliteSidecarLink(physicalLive, afterEntry.linkTarget)) {
      continue;
    }
    // Ignore unrelated non-SQLite files opened concurrently by background runtime/test
    // threads (e.g. module caches, logs, lockfiles), while still counting every new fd
    // matching the target (dev, ino) OR any SQLite database file (catching A-B-A swaps).
    const matchesTargetInode = afterEntry.dev === expected.dev && afterEntry.ino === expected.ino;
    if (!matchesTargetInode && !isSqliteDatabaseFileDescriptor(name)) {
      continue;
    }
    newMainFds.push(afterEntry);
  }
  const [sqliteFd] = newMainFds;
  if (!sqliteFd) {
    try {
      db.close();
    } catch {
      // Preserve primary verification error.
    }
    throw new Error(
      `No newly opened SQLite file descriptor found for ${physicalLive} (expected dev=${expected.dev}, ino=${expected.ino}). Refusing commit with recovery images preserved.`,
    );
  }
  if (newMainFds.length > 1) {
    try {
      db.close();
    } catch {
      // Preserve primary verification error.
    }
    throw new Error(
      `Ambiguous SQLite file descriptor attribution for ${physicalLive}: expected 1 newly opened descriptor, found ${newMainFds.length}. Refusing commit with recovery images preserved.`,
    );
  }
  if (sqliteFd.dev !== expected.dev || sqliteFd.ino !== expected.ino) {
    try {
      db.close();
    } catch {
      // Preserve primary verification error.
    }
    throw new Error(
      `SQLite opened a different inode for ${physicalLive} (opened ${sqliteFd.linkTarget}, dev=${sqliteFd.dev}, ino=${sqliteFd.ino}; expected dev=${expected.dev}, ino=${expected.ino}).`,
    );
  }
  let derivedFd: number;
  try {
    // Derive our retained fsync descriptor directly from SQLite's own open fd
    // so both handles reference the exact same inode by construction.
    derivedFd = fs.openSync(`/proc/self/fd/${sqliteFd.name}`, "r+");
  } catch (error) {
    try {
      db.close();
    } catch {
      // Preserve primary verification error.
    }
    throw new Error(
      `Failed to derive fsync descriptor from SQLite handle /proc/self/fd/${sqliteFd.name} for ${physicalLive}: ${String(error)}.`,
      { cause: error },
    );
  }
  retainedFds.push(derivedFd);
  let derivedStat: fs.BigIntStats;
  try {
    derivedStat = fs.fstatSync(derivedFd, { bigint: true });
  } catch (error) {
    try {
      db.close();
    } catch {
      // Preserve primary verification error.
    }
    throw error;
  }
  if (derivedStat.dev !== expected.dev || derivedStat.ino !== expected.ino) {
    try {
      db.close();
    } catch {
      // Preserve primary verification error.
    }
    throw new Error(
      `Derived fsync descriptor for ${physicalLive} changed identity (dev=${derivedStat.dev}, ino=${derivedStat.ino}; expected dev=${expected.dev}, ino=${expected.ino}).`,
    );
  }
  return { db, fd: derivedFd, sqliteFdName: sqliteFd.name };
}

function assertLiveDestinationsMatch(
  entries: readonly PairRollbackEntry[],
  expectedIdentities?: ReadonlyMap<string, { dev: bigint; ino: bigint }>,
): Map<string, { dev: bigint; ino: bigint }> {
  const identities = new Map<string, { dev: bigint; ino: bigint }>();
  for (const entry of entries) {
    const liveStat = fs.lstatSync(entry.live, { throwIfNoEntry: false });
    if (!liveStat) {
      throw new Error(
        `Paired upgrade rollback target ${entry.live} is missing; refusing to proceed without a verified destination.`,
      );
    }
    let currentPhysical: string;
    try {
      currentPhysical = fs.realpathSync.native(entry.live);
    } catch (error) {
      throw new Error(
        `Paired upgrade rollback target ${entry.live} is dangling or unreadable; refusing to proceed without a verified destination.`,
        { cause: error },
      );
    }
    if (currentPhysical !== entry.physicalLive) {
      throw new Error(
        `Paired upgrade rollback target ${entry.live} now resolves to ${currentPhysical} instead of captured ${entry.physicalLive}.`,
      );
    }
    const physicalStat = fs.statSync(entry.physicalLive, { throwIfNoEntry: false, bigint: true });
    if (!physicalStat?.isFile()) {
      throw new Error(
        `Paired upgrade rollback physical target ${entry.physicalLive} is missing or not a regular file.`,
      );
    }
    const expected = expectedIdentities?.get(entry.physicalLive);
    if (expected && (physicalStat.dev !== expected.dev || physicalStat.ino !== expected.ino)) {
      throw new Error(
        `Paired upgrade rollback physical target ${entry.physicalLive} changed identity before cleanup.`,
      );
    }
    identities.set(entry.physicalLive, { dev: physicalStat.dev, ino: physicalStat.ino });
  }
  return identities;
}

/**
 * 2-phase durable commit under pair-wide SQLite exclusive lock fencing:
 * 1. Write + fsync `committing` (file + dir).
 * 2. In deterministic physicalLive order, checkpoint WAL (TRUNCATE, busy=0, 0-byte WAL)
 *    and hold `PRAGMA locking_mode = EXCLUSIVE` + `BEGIN EXCLUSIVE` across EVERY database
 *    in the pair simultaneously.
 * 3. While all exclusive locks remain held, fsync every main file, any -wal, and parent dir,
 *    record post-commit digests, then write + fsync pair-bound `committed`, `commit-verified`,
 *    and `seal-verified` JSON (file + dir).
 * 4. Release all `BEGIN EXCLUSIVE` locks only after `seal-verified` is durably published.
 */
function fsyncAndRetainFd(pathname: string, retainedFds: number[], directory = false): void {
  const fd = fs.openSync(pathname, directory ? "r" : "r+");
  retainedFds.push(fd);
  try {
    fs.fsyncSync(fd);
  } catch (error) {
    if (
      !(
        process.platform === "win32" &&
        directory &&
        (hasErrnoCode(error, "EISDIR") ||
          hasErrnoCode(error, "EPERM") ||
          hasErrnoCode(error, "EACCES"))
      )
    ) {
      throw error;
    }
  }
}

function commitRunDurably(
  manifest: PairRollbackManifest,
  log?: { warn?: (message: string) => void },
  exclusiveBoundaryToken?: symbol,
): Map<string, { dev: bigint; ino: bigint }> {
  const expectedIdentities = assertLiveDestinationsMatch(manifest.entries);
  const committingPath = resolveCommittingPath(manifest.backupDir);
  const committedPath = resolveCommittedPath(manifest.backupDir);
  writeDurableMarker(manifest.backupDir, committingPath, `${manifest.runId}\n`);
  const sortedEntries = [...manifest.entries].toSorted((a, b) =>
    a.physicalLive.localeCompare(b.physicalLive),
  );
  // Acquire the shared boundary BEFORE acquiring `openGate` so a failed boundary acquisition
  // never strands open-gate lockfiles without an owner!
  const sharedBoundary =
    exclusiveBoundaryToken === undefined
      ? acquireStateDirPairBoundaryShared(path.dirname(manifest.backupDir))
      : undefined;
  let openGate: { token: symbol; release: () => void };
  try {
    openGate = acquireSqliteInodeExclusiveOpenGate([...expectedIdentities.values()]);
  } catch (error) {
    sharedBoundary?.release();
    throw error;
  }
  const lockedHandles: Array<{
    physicalLive: string;
    fd: number;
    sqliteFdName: string;
    db: ReturnType<typeof openNodeSqliteDatabase>;
  }> = [];
  const retainedFds: number[] = [];
  let doubleReleaseError: Error | undefined;
  try {
    for (const entry of sortedEntries) {
      const expected = expectedIdentities.get(entry.physicalLive);
      if (!expected) {
        throw new Error(
          `Paired upgrade rollback target ${entry.physicalLive} has no verified destination identity.`,
        );
      }
      const { db, fd, sqliteFdName } = openVerifiedSqliteHandle(
        entry.physicalLive,
        expected,
        retainedFds,
        openGate.token,
        exclusiveBoundaryToken,
      );
      lockedHandles.push({ physicalLive: entry.physicalLive, fd, sqliteFdName, db });
      const afterOpen = assertLiveDestinationsMatch([entry]).get(entry.physicalLive);
      if (!afterOpen || afterOpen.dev !== expected.dev || afterOpen.ino !== expected.ino) {
        throw new Error(
          `Paired upgrade rollback target ${entry.physicalLive} changed identity after SQLite open.`,
        );
      }
      checkpointAndAcquireWriterLock(db, entry.physicalLive, expected, sqliteFdName);
    }
    const lockedByPath = new Map(lockedHandles.map((handle) => [handle.physicalLive, handle]));
    const liveDigests = new Map<string, { size: number; sha256: string }>();
    for (const { physicalLive, fd } of lockedHandles) {
      const walPath = `${physicalLive}-wal`;
      // Sync through the retained descriptor (kept open until AFTER `committed` is published
      // so closing any descriptor cannot drop SQLite's POSIX fcntl writer locks).
      fs.fsyncSync(fd);
      if (fs.existsSync(walPath)) {
        fsyncAndRetainFd(walPath, retainedFds);
      }
      fsyncPath(path.dirname(physicalLive), true);
      liveDigests.set(physicalLive, hashFileDescriptorSync(fd));
    }
    // Re-verify pathname->(dev, ino) AND kernel exclusive lock immediately before
    // publishing `committed`, since SQLite locks do not prevent pathname replacement.
    assertLiveDestinationsMatch(sortedEntries, expectedIdentities);
    for (const entry of sortedEntries) {
      const expected = expectedIdentities.get(entry.physicalLive);
      const handle = lockedByPath.get(entry.physicalLive);
      if (!expected || !handle || !hasSqliteExclusiveProcLock(expected, handle.sqliteFdName)) {
        throw new Error(
          `Paired upgrade rollback target ${entry.physicalLive} lost exclusive lock ownership before committed publication.`,
        );
      }
    }
    const committedPayload: CommittedRecord = {
      v: 1,
      runId: manifest.runId,
      entries: manifest.entries.map((entry) => {
        const verified = expectedIdentities.get(entry.physicalLive);
        const digest = liveDigests.get(entry.physicalLive);
        if (!verified || !digest) {
          throw new Error(
            `Paired upgrade rollback target ${entry.physicalLive} missing verified inode or digest for committed record.`,
          );
        }
        return {
          physicalLive: entry.physicalLive,
          backupSha256: entry.sha256,
          liveDev: verified.dev.toString(10),
          liveIno: verified.ino.toString(10),
          liveSize: digest.size,
          liveSha256: digest.sha256,
        };
      }),
    };
    const committedJson = JSON.stringify(committedPayload);
    const verifiedPath = resolveCommitVerifiedPath(manifest.backupDir);
    const sealVerifiedPath = resolveSealVerifiedPath(manifest.backupDir);
    // Publish `committed`, re-verify pathname->(dev, ino) AND kernel writer lock
    // while still holding all pair locks and the open gate, then publish durable
    // positive proof (`commit-verified` + `seal-verified`). Any failure before
    // `seal-verified` is renamed leaves `seal-verified` absent so restart HOLDs with
    // 2/2 images; if `seal-verified`'s own dir-fsync fails and the process dies before
    // retraction, restart follows the durability contract above (re-verifying live
    // identity, liveSha256/quick_check, and fresh fsyncs — HOLDing if any check fails,
    // and retiring only when all fresh checks succeed).
    try {
      writeDurableMarker(manifest.backupDir, committedPath, committedJson);
      assertLiveDestinationsMatch(sortedEntries, expectedIdentities);
      for (const entry of sortedEntries) {
        const expected = expectedIdentities.get(entry.physicalLive);
        const handle = lockedByPath.get(entry.physicalLive);
        if (!expected || !handle || !hasSqliteExclusiveProcLock(expected, handle.sqliteFdName)) {
          throw new Error(
            `Paired upgrade rollback target ${entry.physicalLive} lost exclusive lock ownership after committed publication.`,
          );
        }
      }
      // Two-phase `commit-verified` seal + `seal-verified` confirmation:
      // 1. Publish `dirSynced: false` (NOT admissible on restart) and dir-fsync `backupDir`.
      // 2. Write `{ ...committedPayload, dirSynced: true, payloadSha256 }` via temp->fsync->rename->dir-fsync.
      // 3. Only AFTER `commit-verified`'s directory fsync succeeds, publish `seal-verified`
      //    so an EIO or SIGKILL at `commit-verified`'s dir-fsync ALWAYS leaves `seal-verified`
      //    absent and causes restart to HOLD with 2/2 images!
      const sealedJson = JSON.stringify({
        ...committedPayload,
        dirSynced: true,
        payloadSha256: computeCommittedPayloadSha256(committedPayload),
      });
      writeDurableMarker(
        manifest.backupDir,
        verifiedPath,
        JSON.stringify({ ...committedPayload, dirSynced: false }),
      );
      writeDurableMarker(manifest.backupDir, verifiedPath, sealedJson);
      writeDurableMarker(manifest.backupDir, sealVerifiedPath, sealedJson);
    } catch (postPublishError) {
      // FIRST: retract any run-owned `seal-verified` and `commit-verified` markers BEFORE
      // writing `commit-rejected`, so if retraction succeeds and the process is SIGKILLed as
      // `commit-rejected` begins writing, restart sees no `seal-verified` and HOLDs with 2/2
      // images. (If retraction fails or the process dies before `commit-rejected` while
      // `seal-verified` remains visible, restart follows the durability contract above:
      // re-verifying live identity, liveSha256/quick_check, and fresh fsyncs — HOLDing if
      // any check fails and retiring only when all fresh checks succeed.)
      for (const proofPath of [sealVerifiedPath, verifiedPath]) {
        try {
          if (
            readVerifiedCommittedRecord(
              manifest.backupDir,
              manifest.runId,
              manifest.entries,
              proofPath,
            )
          ) {
            fs.rmSync(proofPath, { force: true });
            fsyncPath(manifest.backupDir, true);
          }
        } catch (verifiedRollbackError) {
          log?.warn?.(
            `Failed to roll back proof marker ${proofPath} (${formatErrorMessage(verifiedRollbackError)}).`,
          );
        }
      }
      // SECOND: write a durable `commit-rejected` tombstone BEFORE attempting to unlink `committed`,
      // so even if retraction fails (EIO) or the process dies before unlink — and even when
      // rejection was due to lock loss alone with unchanged inodes — restart will ALWAYS HOLD
      // and preserve recovery images. Only unlink `committed` if it belongs to this run.
      try {
        writeDurableMarker(
          manifest.backupDir,
          resolveCommitRejectedPath(manifest.backupDir),
          `${manifest.runId}\n`,
        );
      } catch (tombstoneError) {
        log?.warn?.(
          `Failed to write commit-rejected marker in ${manifest.backupDir} (${formatErrorMessage(tombstoneError)}).`,
        );
      }
      try {
        if (readVerifiedCommittedRecord(manifest.backupDir, manifest.runId, manifest.entries)) {
          fs.rmSync(committedPath, { force: true });
          fsyncPath(manifest.backupDir, true);
        }
      } catch (rollbackMarkerError) {
        log?.warn?.(
          `Failed to roll back committed marker ${committedPath} after post-publication mismatch (${formatErrorMessage(rollbackMarkerError)}); commit-rejected marker will hold recovery on restart.`,
        );
      }
      throw postPublishError;
    }
  } finally {
    try {
      for (const { physicalLive, db } of lockedHandles) {
        let rollbackErr: unknown;
        let closeErr: unknown;
        try {
          if (db.isTransaction) {
            db.exec("ROLLBACK;");
          }
        } catch (error) {
          rollbackErr = error;
        }
        try {
          if (db.isOpen) {
            db.close();
          }
        } catch (error) {
          closeErr = error;
        }
        if (rollbackErr !== undefined && closeErr !== undefined) {
          const msg = `Failed to release commit writer lock on ${physicalLive} (rollback: ${formatErrorMessage(rollbackErr)}; close: ${formatErrorMessage(closeErr)}).`;
          log?.warn?.(msg);
          doubleReleaseError ??= new Error(msg, { cause: closeErr });
        }
      }
      for (const fd of retainedFds) {
        try {
          fs.closeSync(fd);
        } catch {
          // Best-effort close of retained fsync descriptors after publication.
        }
      }
    } finally {
      try {
        openGate.release();
      } finally {
        sharedBoundary?.release();
      }
    }
  }
  if (doubleReleaseError) {
    throw doubleReleaseError;
  }
  return expectedIdentities;
}

/**
 * Ordered post-commit cleanup: first verify live destinations, then retire the root
 * `.upgrade-pair-rollback-restoring` fence FIRST (if removing the admission-blocking
 * root fence fails, throw a named HOLD BEFORE removing manifests so recovery stays
 * discoverable!). Then best-effort unlink `committing`, manifests, backups, and `committed`.
 */
function cleanupCommittedRunBestEffort(
  resolvedStateDir: string,
  manifest: PairRollbackManifest,
  log?: { warn?: (message: string) => void },
  label = "Paired state upgrade completed",
  expectedIdentities?: ReadonlyMap<string, { dev: bigint; ino: bigint }>,
): void {
  assertLiveDestinationsMatch(manifest.entries, expectedIdentities);
  const rootRestoring = resolveStateDirRestoringPath(resolvedStateDir);
  try {
    fs.rmSync(rootRestoring, { force: true });
    fsyncPath(resolvedStateDir, true);
  } catch (error) {
    throw new Error(
      `HOLD: Failed to retire restoring fence ${rootRestoring} (${formatErrorMessage(error)}). Manifests and backups in ${manifest.backupDir} are preserved so recovery remains discoverable.`,
      { cause: error },
    );
  }
  try {
    fs.rmSync(resolveRestoringPath(manifest.backupDir), { force: true });
    fs.rmSync(resolveCommittingPath(manifest.backupDir), { force: true });
    fsyncPath(manifest.backupDir, true);
    fs.rmSync(resolveManifestPath(resolvedStateDir), { force: true });
    fsyncPath(resolvedStateDir, true);
    fs.rmSync(resolveInnerManifestPath(manifest.backupDir), { force: true });
    fsyncPath(manifest.backupDir, true);
    for (const entry of manifest.entries) {
      fs.rmSync(entry.backup, { force: true });
    }
    fsyncPath(manifest.backupDir, true);
    fs.rmSync(resolveCommittedPath(manifest.backupDir), { force: true });
    fs.rmSync(resolveCommitVerifiedPath(manifest.backupDir), { force: true });
    fs.rmSync(resolveSealVerifiedPath(manifest.backupDir), { force: true });
    fsyncPath(manifest.backupDir, true);
    fs.rmdirSync(manifest.backupDir);
    fsyncPath(resolvedStateDir, true);
  } catch (error) {
    log?.warn?.(
      `${label}, but cleanup of ${manifest.backupDir} failed: ${formatErrorMessage(error)}`,
    );
  }
}

/**
 * Pilot-safe sealed settlement: retires the admission-blocking root restoring marker and
 * pending manifests so later admission and migrations are unblocked, while RETAINING both
 * verified backup images on disk (inventoried in `settled`) for offline operator retirement.
 */
function settleSealedManifestRetainingBackups(
  resolvedStateDir: string,
  manifest: PairRollbackManifest,
  log: { info: (message: string) => void; warn?: (message: string) => void },
  expectedIdentities: ReadonlyMap<string, { dev: bigint; ino: bigint }>,
): void {
  assertLiveDestinationsMatch(manifest.entries, expectedIdentities);
  const rootRestoring = resolveStateDirRestoringPath(resolvedStateDir);
  try {
    fs.rmSync(rootRestoring, { force: true });
    fsyncPath(resolvedStateDir, true);
  } catch (error) {
    throw new Error(
      `HOLD: Failed to retire restoring fence ${rootRestoring} (${formatErrorMessage(error)}). Manifests and backups in ${manifest.backupDir} are preserved so recovery remains discoverable.`,
      { cause: error },
    );
  }
  const inventory = JSON.stringify({
    v: 1,
    runId: manifest.runId,
    settledAt: new Date().toISOString(),
    retainedBackups: manifest.entries.map((entry) => ({
      live: entry.live,
      backup: entry.backup,
      size: entry.size,
      sha256: entry.sha256,
    })),
  });
  writeDurableMarker(manifest.backupDir, resolveSettledPath(manifest.backupDir), `${inventory}\n`);
  fs.rmSync(resolveRestoringPath(manifest.backupDir), { force: true });
  fs.rmSync(resolveCommittingPath(manifest.backupDir), { force: true });
  fsyncPath(manifest.backupDir, true);
  fs.rmSync(resolveManifestPath(resolvedStateDir), { force: true });
  fsyncPath(resolvedStateDir, true);
  fs.rmSync(resolveInnerManifestPath(manifest.backupDir), { force: true });
  fsyncPath(manifest.backupDir, true);
  log.info(
    `Settled sealed paired upgrade ${manifest.runId} for admission; verified backup images retained in ${manifest.backupDir} (${manifest.entries.map((e) => e.backup).join(", ")}) for offline retirement.`,
  );
}

function findInnerManifestPath(resolvedStateDir: string): string | undefined {
  let entries: string[];
  try {
    entries = fs.readdirSync(resolvedStateDir);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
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
    const inner = resolveInnerManifestPath(candidateDir);
    const innerStat = fs.lstatSync(inner, { throwIfNoEntry: false });
    if (innerStat?.isFile() && !innerStat.isSymbolicLink()) {
      return inner;
    }
  }
  return undefined;
}

function hasNonEmptySidecar(physicalPath: string, suffix: "-wal" | "-journal"): boolean {
  return (fs.statSync(`${physicalPath}${suffix}`, { throwIfNoEntry: false })?.size ?? 0) > 0;
}

function readPairRollbackManifest(stateDir: string): PairRollbackManifest | undefined {
  const resolvedStateDir = path.resolve(stateDir);
  const topLevelPath = resolveManifestPath(resolvedStateDir);
  const manifestPath = fs.existsSync(topLevelPath)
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
  const ownerProcessInstanceId =
    "ownerProcessInstanceId" in parsed && typeof parsed.ownerProcessInstanceId === "string"
      ? parsed.ownerProcessInstanceId
      : undefined;
  return {
    v: 1,
    runId: parsed.runId,
    backupDir: expectedBackupDir,
    ...(ownerProcessInstanceId ? { ownerProcessInstanceId } : {}),
    entries,
  };
}

export function hasPendingNonTrialPairRollback(stateDir: string): boolean {
  const resolvedStateDir = path.resolve(stateDir);
  if (fs.existsSync(resolveManifestPath(resolvedStateDir))) {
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
    const ownerProcessInstanceId = getCurrentSqliteOpenGateProcessInstanceId();
    const manifest: PairRollbackManifest = {
      v: 1,
      runId,
      backupDir,
      ownerProcessInstanceId,
      entries,
    };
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

export type NonTrialPairRollbackState =
  | { kind: "none" }
  | { kind: "pre-commit"; backupDir: string; pairPaths: string }
  | { kind: "ambiguous"; backupDir: string; pairPaths: string }
  | { kind: "sealed"; backupDir: string; pairPaths: string }
  | { kind: "hold"; backupDir: string; pairPaths: string; reason: string };

export function classifyNonTrialPairRollbackState(stateDir: string): NonTrialPairRollbackState {
  const resolvedStateDir = path.resolve(stateDir);
  const manifest = readPairRollbackManifest(resolvedStateDir);
  if (!manifest) {
    return { kind: "none" };
  }
  const pairPaths = manifest.entries.map((entry) => entry.live).join(", ");
  const damagedMarkerReason = findDamagedMarkerReason(
    manifest.backupDir,
    manifest.runId,
    resolvedStateDir,
  );
  if (damagedMarkerReason) {
    return {
      kind: "hold",
      backupDir: manifest.backupDir,
      pairPaths,
      reason: `HOLD: Damaged paired state upgrade record in ${manifest.backupDir} (pair: ${pairPaths}): ${damagedMarkerReason}. Refusing restore or cleanup with manifests and pre-upgrade images preserved.`,
    };
  }
  if (hasRegularFile(resolveCommitRejectedPath(manifest.backupDir))) {
    return {
      kind: "hold",
      backupDir: manifest.backupDir,
      pairPaths,
      reason: `HOLD: Paired state upgrade commit in ${manifest.backupDir} (pair: ${pairPaths}) was rejected after publication. Activation stays stopped with manifests and pre-upgrade images preserved; inspect the held pair before attended recovery.`,
    };
  }
  const committedPath = resolveCommittedPath(manifest.backupDir);
  if (hasRegularFile(committedPath)) {
    const verified = readVerifiedCommittedRecord(
      manifest.backupDir,
      manifest.runId,
      manifest.entries,
    );
    const postVerified =
      verified &&
      readVerifiedCommittedRecord(
        manifest.backupDir,
        manifest.runId,
        manifest.entries,
        resolveCommitVerifiedPath(manifest.backupDir),
        { requireDirSynced: true },
      );
    const sealVerified =
      postVerified &&
      readVerifiedCommittedRecord(
        manifest.backupDir,
        manifest.runId,
        manifest.entries,
        resolveSealVerifiedPath(manifest.backupDir),
        { requireDirSynced: true },
      );
    if (!verified || !postVerified || !sealVerified) {
      return {
        kind: "hold",
        backupDir: manifest.backupDir,
        pairPaths,
        reason: `HOLD: Paired state upgrade committed record in ${manifest.backupDir} (pair: ${pairPaths}) lacks complete durable seal proof (commit-verified/seal-verified). Activation stays stopped with manifests and pre-upgrade images preserved.`,
      };
    }
    if (
      !committedRecordsAgree(verified, postVerified) ||
      !committedRecordsAgree(verified, sealVerified)
    ) {
      return {
        kind: "hold",
        backupDir: manifest.backupDir,
        pairPaths,
        reason: `HOLD: Contradictory paired state upgrade commit records in ${manifest.backupDir} (pair: ${pairPaths}): committed, commit-verified, and seal-verified payloads disagree. Refusing cleanup with manifests and pre-upgrade images preserved.`,
      };
    }
    return { kind: "sealed", backupDir: manifest.backupDir, pairPaths };
  }
  if (
    hasRegularFile(resolveCommitVerifiedPath(manifest.backupDir)) ||
    hasRegularFile(resolveSealVerifiedPath(manifest.backupDir))
  ) {
    return {
      kind: "hold",
      backupDir: manifest.backupDir,
      pairPaths,
      reason: `HOLD: Inconsistent paired state upgrade commit record in ${manifest.backupDir} (pair: ${pairPaths}): later seal evidence (commit-verified/seal-verified) is present while committed is missing. Refusing automatic restore with manifests and pre-upgrade images preserved.`,
    };
  }
  if (
    isAmbiguousCommitRun(manifest.backupDir) ||
    hasRegularFile(resolveRestoringPath(manifest.backupDir)) ||
    hasRegularFile(resolveStateDirRestoringPath(resolvedStateDir))
  ) {
    return { kind: "ambiguous", backupDir: manifest.backupDir, pairPaths };
  }
  return { kind: "pre-commit", backupDir: manifest.backupDir, pairPaths };
}

export function inspectPendingNonTrialPairRollbackHold(stateDir: string): string | undefined {
  const classified = classifyNonTrialPairRollbackState(stateDir);
  if (classified.kind === "hold") {
    return classified.reason;
  }
  if (classified.kind === "ambiguous") {
    return `HOLD: Ambiguous paired state upgrade commit detected in ${classified.backupDir} (pair: ${classified.pairPaths}; commit marker absent while committing/restoring is present). In-product automated restore is disabled for this pilot; stop and inhibit relaunch of ALL state-directory users (Gateway, Doctor, CLI, worker hosts, native apps) and follow the manual offline recovery procedure in ${MANUAL_OFFLINE_RECOVERY_DOC}.`;
  }
  return undefined;
}

export async function restoreNonTrialPairRollback(
  stateDir: string,
  log: { info: (message: string) => void; warn?: (message: string) => void },
): Promise<boolean> {
  const resolvedStateDir = path.resolve(stateDir);
  const manifest = readPairRollbackManifest(resolvedStateDir);
  if (!manifest) {
    const unrelatedPending = listPendingSqliteInodeOpenGateReleaseKeys();
    if (unrelatedPending.length > 0) {
      log.warn?.(
        `Unrelated pending SQLite open-gate releases remain tracked for retry (${unrelatedPending.join(", ")}); not blocking ${resolvedStateDir}.`,
      );
    }
    return false;
  }
  // Drain only pending open-gate releases for the inodes THIS stateDir's manifest needs,
  // so a persistent fault on an unrelated directory's inode does not refuse recovery here.
  const neededIdentities: Array<{ dev: bigint; ino: bigint }> = [];
  for (const entry of manifest.entries) {
    for (const candidatePath of [entry.physicalLive, entry.live]) {
      const stat = fs.lstatSync(candidatePath, { bigint: true, throwIfNoEntry: false });
      if (stat) {
        neededIdentities.push({ dev: stat.dev, ino: stat.ino });
      }
    }
  }
  retryPendingSqliteInodeOpenGateReleases(neededIdentities);
  const remainingPending = listPendingSqliteInodeOpenGateReleaseKeys();
  if (remainingPending.length > 0) {
    log.warn?.(
      `Unrelated pending SQLite open-gate releases remain tracked for retry (${remainingPending.join(", ")}); proceeding with ${resolvedStateDir}.`,
    );
  }
  const damagedMarkerReason = findDamagedMarkerReason(
    manifest.backupDir,
    manifest.runId,
    resolvedStateDir,
  );
  if (damagedMarkerReason) {
    throw new Error(
      `Damaged paired state upgrade record in ${manifest.backupDir}: ${damagedMarkerReason}. Refusing restore or cleanup with manifests and pre-upgrade images preserved.`,
    );
  }
  if (hasRegularFile(resolveCommitRejectedPath(manifest.backupDir))) {
    throw new Error(
      `Paired state upgrade commit in ${manifest.backupDir} was rejected after publication. Activation stays stopped with manifests and pre-upgrade images preserved; run attended recovery to restore or settle.`,
    );
  }
  const committedPath = resolveCommittedPath(manifest.backupDir);
  if (hasRegularFile(committedPath)) {
    const verified = readVerifiedCommittedRecord(
      manifest.backupDir,
      manifest.runId,
      manifest.entries,
    );
    if (!verified) {
      throw new Error(
        `Paired upgrade committed record in ${manifest.backupDir} is unreadable or does not match the captured pair. Activation stays stopped with manifests and pre-upgrade images preserved.`,
      );
    }
    const postVerified = readVerifiedCommittedRecord(
      manifest.backupDir,
      manifest.runId,
      manifest.entries,
      resolveCommitVerifiedPath(manifest.backupDir),
      { requireDirSynced: true },
    );
    if (!postVerified) {
      throw new Error(
        `Paired upgrade committed record in ${manifest.backupDir} lacks durable post-verification proof (commit-verified). Activation stays stopped with manifests and pre-upgrade images preserved.`,
      );
    }
    const sealVerified = readVerifiedCommittedRecord(
      manifest.backupDir,
      manifest.runId,
      manifest.entries,
      resolveSealVerifiedPath(manifest.backupDir),
      { requireDirSynced: true },
    );
    if (!sealVerified) {
      throw new Error(
        `Paired upgrade committed record in ${manifest.backupDir} lacks durable seal-verified proof (seal-verified). Activation stays stopped with manifests and pre-upgrade images preserved.`,
      );
    }
    if (
      !committedRecordsAgree(verified, postVerified) ||
      !committedRecordsAgree(verified, sealVerified)
    ) {
      throw new Error(
        `Contradictory paired state upgrade commit records in ${manifest.backupDir}: committed, commit-verified, and seal-verified payloads disagree. Refusing cleanup with manifests and pre-upgrade images preserved.`,
      );
    }
    const committedIdentities = new Map(
      sealVerified.entries.map((entry) => [
        entry.physicalLive,
        { dev: BigInt(entry.liveDev), ino: BigInt(entry.liveIno) },
      ]),
    );
    const liveIdentities = assertLiveDestinationsMatch(manifest.entries, committedIdentities);
    // Refuse sealed settlement while the owning OS process is still alive (or unprovable),
    // while ANY in-process gate/mutex remains, or while any other OS process holds target FDs.
    assertOwnerProcessExitedForSealedCleanup(manifest.ownerProcessInstanceId, manifest.backupDir);
    assertSqliteInodesNotFencedInProcess([...liveIdentities.values()]);
    assertNoOtherProcessHoldsTargetInodes(manifest.entries);
    await closeStateDirScopedDatabaseHandlesAsync(resolvedStateDir, manifest.entries);
    const boundary = acquireStateDirPairBoundaryExclusive(resolvedStateDir);
    try {
      // Re-establish durability and verify both live DBs independently before settling.
      // When `committing` is still present, commitRunDurably did not finish
      // (no post-commit runtime writes could have occurred), so enforce exact `liveSha256` +
      // `liveSize` + 0-byte WAL alongside `PRAGMA quick_check(1)` and fresh fsyncs.
      verifyCommittedLiveDatabasePair(
        sealVerified.entries,
        {
          requireExactCommittedBytes: isAmbiguousCommitRun(manifest.backupDir),
        },
        boundary.token,
      );
      for (const entry of manifest.entries) {
        fsyncPath(entry.physicalLive);
        fsyncPath(path.dirname(entry.physicalLive), true);
      }
      fsyncPath(manifest.backupDir, true);
      // Pair-bound `committed` + `commit-verified` + `seal-verified` match and owning process
      // has exited: settle pending manifests for admission while RETAINING backup images on disk.
      settleSealedManifestRetainingBackups(resolvedStateDir, manifest, log, committedIdentities);
    } finally {
      boundary.release();
    }
    return false;
  }
  if (
    hasRegularFile(resolveCommitVerifiedPath(manifest.backupDir)) ||
    hasRegularFile(resolveSealVerifiedPath(manifest.backupDir))
  ) {
    throw new Error(
      `HOLD: Inconsistent paired state upgrade commit record in ${manifest.backupDir}: later seal evidence (commit-verified/seal-verified) is present while committed is missing. Refusing rollback restore with manifests and pre-upgrade images preserved.`,
    );
  }
  if (
    isAmbiguousCommitRun(manifest.backupDir) ||
    hasRegularFile(resolveRestoringPath(manifest.backupDir)) ||
    hasRegularFile(resolveStateDirRestoringPath(resolvedStateDir))
  ) {
    const pairPaths = manifest.entries.map((entry) => entry.live).join(", ");
    throw new Error(
      `HOLD: Ambiguous or interrupted paired state upgrade commit detected in ${manifest.backupDir} (pair: ${pairPaths}). In-product automated restore is disabled for this pilot; activation stays stopped with manifests, markers, and pre-upgrade images preserved. Stop and inhibit relaunch of ALL state-directory users and follow ${MANUAL_OFFLINE_RECOVERY_DOC}.`,
    );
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
  }
  const liveIdentities = assertLiveDestinationsMatch(manifest.entries);
  // Refuse BEFORE closing handles or mutating files if any pair member is fenced in-process
  // OR held open by another OS process (or if /proc custody inspection is unavailable).
  assertSqliteInodesNotFencedInProcess([...liveIdentities.values()]);
  assertNoOtherProcessHoldsTargetInodes(manifest.entries);
  // Close ONLY handles belonging to `resolvedStateDir` (never unrelated cached databases!).
  await closeStateDirScopedDatabaseHandlesAsync(resolvedStateDir, manifest.entries);
  // Hold the OS-kernel EXCLUSIVE cross-process boundary across staging, replacement,
  // sidecar removal, final verification, and cleanup so NO reader in ANY process can
  // observe an intermediate mixed pair.
  const boundary = acquireStateDirPairBoundaryExclusive(resolvedStateDir);
  try {
    const restoreGate = acquireSqliteInodeExclusiveOpenGate([...liveIdentities.values()]);
    try {
      const staged: Array<{ entry: PairRollbackEntry; stagedPath: string }> = [];
      try {
        for (const entry of manifest.entries) {
          const stagedPath = `${entry.physicalLive}.pair-restore-staged-${manifest.runId}`;
          fs.rmSync(stagedPath, { force: true });
          await copySqliteFile(
            entry.backup,
            stagedPath,
            fs.lstatSync(entry.backup, { bigint: true }),
            {
              clone: "never",
            },
          );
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
      // Durable restore-in-progress markers (both inside backupDir AND at stateDir root for
      // O(1) opener checks under the shared boundary) BEFORE any destructive rename or sidecar
      // removal. If rename #2 fails or the process dies mid-replacement, `.upgrade-pair-rollback-restoring`
      // stays on disk and fences ALL openers until offline recovery completes!
      writeDurableMarker(
        manifest.backupDir,
        resolveRestoringPath(manifest.backupDir),
        `${manifest.runId}\n`,
      );
      writeDurableMarker(
        resolvedStateDir,
        resolveStateDirRestoringPath(resolvedStateDir),
        `${manifest.runId}\n`,
      );
      try {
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
      } catch (replaceError) {
        throw new Error(
          `HOLD: Paired state upgrade rollback failed during live replacement in ${manifest.backupDir} (${formatErrorMessage(replaceError)}). Durable restoring marker ${PAIR_ROLLBACK_STATE_DIR_RESTORING_NAME}, manifests, and verified backup images are preserved; follow ${MANUAL_OFFLINE_RECOVERY_DOC}.`,
          { cause: replaceError },
        );
      }
    } finally {
      restoreGate.release();
    }
    const verifiedIdentities = commitRunDurably(manifest, log, boundary.token);
    cleanupCommittedRunBestEffort(
      resolvedStateDir,
      manifest,
      log,
      "Restored paired upgrade databases",
      verifiedIdentities,
    );
  } finally {
    boundary.release();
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
  const verifiedIdentities = commitRunDurably(rollback.manifest, log);
  cleanupCommittedRunBestEffort(
    rollback.stateDir,
    rollback.manifest,
    log,
    "Paired state upgrade completed",
    verifiedIdentities,
  );
}

export function formatPairRollbackFailure(migrationError: unknown, restoreError: unknown): Error {
  return new Error(
    `Paired state upgrade failed (${formatErrorMessage(migrationError)}) and automatic rollback also failed (${formatErrorMessage(restoreError)}). Activation stays stopped; preserve the state directory and restore a verified backup.`,
    { cause: migrationError },
  );
}
