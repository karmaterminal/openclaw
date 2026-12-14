import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hasErrnoCode } from "../infra/errno.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  acquireSqliteInodeExclusiveOpenGate,
  acquireStateDirPairBoundaryExclusive,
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
const PAIR_ROLLBACK_RETIRING_NAME = "retiring";
const PAIR_ROLLBACK_DIR_PREFIX = ".upgrade-pair-rollback-";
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

function resolveRetiringPath(backupDir: string): string {
  return path.join(backupDir, PAIR_ROLLBACK_RETIRING_NAME);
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
    throw new Error(
      `HOLD: Owning process ${ownerProcessInstanceId} is still alive (current process) for sealed paired upgrade in ${backupDir}. Crash/sealed-after-exit settlement requires the owning process to exit first; backups and manifests preserved.`,
    );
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
    PAIR_ROLLBACK_RETIRING_NAME,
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
    PAIR_ROLLBACK_RETIRING_NAME,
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

function assertOwnerMatchesCurrentProcess(
  ownerProcessInstanceId: string | undefined,
  backupDir: string,
): string {
  const currentInstanceId = getCurrentSqliteOpenGateProcessInstanceId();
  if (!ownerProcessInstanceId || ownerProcessInstanceId !== currentInstanceId) {
    throw new Error(
      `HOLD: Paired state upgrade in ${backupDir} is owned by ${ownerProcessInstanceId ?? "unknown"}, not current process incarnation ${currentInstanceId}. Refusing completion/retirement with manifests and backups preserved.`,
    );
  }
  return currentInstanceId;
}

function commitRunDurably(
  resolvedStateDir: string,
  manifest: PairRollbackManifest,
  log?: { warn?: (message: string) => void },
  held?: {
    exclusiveBoundary: { token: symbol; assertHeld: () => void };
    openGate: { token: symbol };
    expectedIdentities: Map<string, { dev: bigint; ino: bigint }>;
  },
): Map<string, { dev: bigint; ino: bigint }> {
  // Verify exact owning process incarnation and marker integrity BEFORE any filesystem
  // write or lock acquisition so foreign/damaged calls fail closed with zero side effects.
  assertOwnerMatchesCurrentProcess(manifest.ownerProcessInstanceId, manifest.backupDir);
  const damagedMarkerReason = findDamagedMarkerReason(
    manifest.backupDir,
    manifest.runId,
    resolvedStateDir,
  );
  if (damagedMarkerReason) {
    throw new Error(
      `HOLD: Damaged paired state upgrade record in ${manifest.backupDir}: ${damagedMarkerReason}. Refusing completion with manifests and pre-upgrade images preserved; see ${MANUAL_OFFLINE_RECOVERY_DOC}.`,
    );
  }
  const expectedIdentities =
    held?.expectedIdentities ?? assertLiveDestinationsMatch(manifest.entries);
  const committingPath = resolveCommittingPath(manifest.backupDir);
  const committedPath = resolveCommittedPath(manifest.backupDir);
  const sortedEntries = [...manifest.entries].toSorted((a, b) =>
    a.physicalLive.localeCompare(b.physicalLive),
  );
  const ownedBoundary = held ? undefined : acquireStateDirPairBoundaryExclusive(resolvedStateDir);
  const exclusiveBoundary = held?.exclusiveBoundary ?? ownedBoundary!;
  let ownedOpenGate: { token: symbol; release: () => void } | undefined;
  let openGate: { token: symbol };
  try {
    if (held) {
      openGate = held.openGate;
    } else {
      ownedOpenGate = acquireSqliteInodeExclusiveOpenGate([...expectedIdentities.values()]);
      openGate = ownedOpenGate;
    }
  } catch (error) {
    ownedBoundary?.release();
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
    exclusiveBoundary.assertHeld();
    writeDurableMarker(manifest.backupDir, committingPath, `${manifest.runId}\n`);
    for (const entry of sortedEntries) {
      exclusiveBoundary.assertHeld();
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
        exclusiveBoundary.token,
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
      exclusiveBoundary.assertHeld();
      writeDurableMarker(
        manifest.backupDir,
        verifiedPath,
        JSON.stringify({ ...committedPayload, dirSynced: false }),
      );
      exclusiveBoundary.assertHeld();
      writeDurableMarker(manifest.backupDir, verifiedPath, sealedJson);
      exclusiveBoundary.assertHeld();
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
        ownedOpenGate?.release();
      } finally {
        ownedBoundary?.release();
      }
    }
  }
  if (doubleReleaseError) {
    throw doubleReleaseError;
  }
  return expectedIdentities;
}

type BackupImageInventoryItem = {
  live: string;
  backup: string;
  expectedSize: number;
  expectedSha256: string;
  present: boolean;
  verified: boolean;
  observedSize?: number;
  observedSha256?: string;
};

function inspectBackupImagesStatus(entries: readonly PairRollbackEntry[]): {
  items: BackupImageInventoryItem[];
  presentCount: number;
  verifiedCount: number;
} {
  const items = entries.map((entry) => {
    const stat = fs.lstatSync(entry.backup, { throwIfNoEntry: false, bigint: true });
    const present = Boolean(stat?.isFile() && !stat.isSymbolicLink());
    let verified = false;
    let observedSize: number | undefined;
    let observedSha256: string | undefined;
    if (present && stat) {
      observedSize = Number(stat.size);
      try {
        observedSha256 = hashPublishedFileSync(entry.backup, stat).sha256;
        verified = observedSize === entry.size && observedSha256 === entry.sha256;
      } catch {
        verified = false;
      }
    }
    return {
      live: entry.live,
      backup: entry.backup,
      expectedSize: entry.size,
      expectedSha256: entry.sha256,
      present,
      verified,
      ...(observedSize !== undefined ? { observedSize } : {}),
      ...(observedSha256 !== undefined ? { observedSha256 } : {}),
    };
  });
  return {
    items,
    presentCount: items.filter((item) => item.present).length,
    verifiedCount: items.filter((item) => item.verified).length,
  };
}

function writeSettledInventoryJson(
  manifest: PairRollbackManifest,
  status: {
    items: BackupImageInventoryItem[];
    presentCount: number;
    verifiedCount: number;
  },
  options?: { cleanupDebt?: boolean; reason?: string },
): void {
  const inventory = JSON.stringify({
    v: 1,
    runId: manifest.runId,
    settledAt: new Date().toISOString(),
    cleanupDebt: options?.cleanupDebt === true,
    ...(options?.reason ? { reason: options.reason } : {}),
    presentCount: status.presentCount,
    verifiedCount: status.verifiedCount,
    totalCount: status.items.length,
    retainedBackups: status.items,
  });
  writeDurableMarker(manifest.backupDir, resolveSettledPath(manifest.backupDir), `${inventory}\n`);
}

/**
 * Owner-bound post-commit backup retirement (under held exclusive boundary + open gates):
 * re-verifies owner incarnation, markers, all three agreeing seal records, live destinations,
 * and every backup image on disk BEFORE writing `retiring` or deleting anything. Any failure
 * after `retiring` writes a durable `settled` inventory marked `cleanupDebt: true` and throws
 * a named `HOLD: CLEANUP DEBT` error so half-retired archives are never reported clean.
 */
function cleanupCommittedRunBestEffort(
  resolvedStateDir: string,
  manifest: PairRollbackManifest,
  log?: { warn?: (message: string) => void },
  label = "Paired state upgrade completed",
  expectedIdentities?: ReadonlyMap<string, { dev: bigint; ino: bigint }>,
  assertBoundaryHeld?: () => void,
): void {
  assertBoundaryHeld?.();
  assertOwnerMatchesCurrentProcess(manifest.ownerProcessInstanceId, manifest.backupDir);
  const damagedMarkerReason = findDamagedMarkerReason(
    manifest.backupDir,
    manifest.runId,
    resolvedStateDir,
  );
  if (damagedMarkerReason) {
    throw new Error(
      `HOLD: Damaged paired state upgrade record in ${manifest.backupDir}: ${damagedMarkerReason}. Refusing backup retirement with manifests and images preserved; see ${MANUAL_OFFLINE_RECOVERY_DOC}.`,
    );
  }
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
  if (
    !verified ||
    !postVerified ||
    !sealVerified ||
    !committedRecordsAgree(verified, postVerified) ||
    !committedRecordsAgree(verified, sealVerified)
  ) {
    throw new Error(
      `HOLD: Paired state upgrade seal records in ${manifest.backupDir} are incomplete or disagree at retirement start. Refusing backup deletion with manifests and images preserved.`,
    );
  }
  assertLiveDestinationsMatch(manifest.entries, expectedIdentities);
  const preDeleteBackups = inspectBackupImagesStatus(manifest.entries);
  if (
    preDeleteBackups.presentCount !== manifest.entries.length ||
    preDeleteBackups.verifiedCount !== manifest.entries.length
  ) {
    throw new Error(
      `HOLD: Paired state upgrade backup verification failed before retirement in ${manifest.backupDir} (${preDeleteBackups.presentCount}/${manifest.entries.length} present, ${preDeleteBackups.verifiedCount}/${manifest.entries.length} verified). Refusing backup deletion with all remaining files preserved.`,
    );
  }
  const rootRestoring = resolveStateDirRestoringPath(resolvedStateDir);
  let retirementStarted = false;
  try {
    assertBoundaryHeld?.();
    writeDurableMarker(
      manifest.backupDir,
      resolveRetiringPath(manifest.backupDir),
      `${manifest.runId}\n`,
    );
    retirementStarted = true;
    for (const entry of manifest.entries) {
      assertBoundaryHeld?.();
      fs.rmSync(entry.backup, { force: true });
      fsyncPath(manifest.backupDir, true);
    }
    assertBoundaryHeld?.();
    fs.rmSync(resolveCommittingPath(manifest.backupDir), { force: true });
    fsyncPath(manifest.backupDir, true);
    assertBoundaryHeld?.();
    fs.rmSync(rootRestoring, { force: true });
    fsyncPath(resolvedStateDir, true);
    assertBoundaryHeld?.();
    fs.rmSync(resolveManifestPath(resolvedStateDir), { force: true });
    fsyncPath(resolvedStateDir, true);
    assertBoundaryHeld?.();
    fs.rmSync(resolveInnerManifestPath(manifest.backupDir), { force: true });
    fsyncPath(manifest.backupDir, true);
    assertBoundaryHeld?.();
    fs.rmSync(resolveCommittedPath(manifest.backupDir), { force: true });
    fs.rmSync(resolveCommitVerifiedPath(manifest.backupDir), { force: true });
    fs.rmSync(resolveSealVerifiedPath(manifest.backupDir), { force: true });
    fs.rmSync(resolveRetiringPath(manifest.backupDir), { force: true });
    fs.rmSync(resolveRestoringPath(manifest.backupDir), { force: true });
    fsyncPath(manifest.backupDir, true);
    fs.rmdirSync(manifest.backupDir);
    fsyncPath(resolvedStateDir, true);
  } catch (error) {
    const reason = formatErrorMessage(error);
    if (retirementStarted && fs.existsSync(manifest.backupDir)) {
      try {
        const remainingStatus = inspectBackupImagesStatus(manifest.entries);
        writeSettledInventoryJson(manifest, remainingStatus, {
          cleanupDebt: true,
          reason,
        });
      } catch {
        // Best-effort inventory; the remaining archive directory without a clean settled
        // file still surfaces as CLEANUP DEBT on subsequent Doctor inspection.
      }
    }
    log?.warn?.(`${label}, but retirement of ${manifest.backupDir} failed: ${reason}`);
    if (reason.startsWith("HOLD:")) {
      throw error;
    }
    throw new Error(
      `HOLD: CLEANUP DEBT: ${label}, but retirement of ${manifest.backupDir} did not finish (${reason}). Remaining archive files are preserved and inventoried for offline disposition; see ${MANUAL_OFFLINE_RECOVERY_DOC}.`,
      { cause: error },
    );
  }
}

/**
 * Pilot-safe sealed settlement: inspects actual on-disk backup presence AND verification
 * separately, writes the durable `settled` inventory BEFORE retiring inner manifest, root
 * restoring fence, or top manifest (wrapping every step in a named HOLD so any I/O failure
 * leaves a discoverable state), and retains remaining backup images on disk for attended
 * offline disposition.
 */
function settleSealedManifestRetainingBackups(
  resolvedStateDir: string,
  manifest: PairRollbackManifest,
  log: { info: (message: string) => void; warn?: (message: string) => void },
  expectedIdentities: ReadonlyMap<string, { dev: bigint; ino: bigint }>,
  assertBoundaryHeld?: () => void,
): void {
  assertBoundaryHeld?.();
  assertLiveDestinationsMatch(manifest.entries, expectedIdentities);
  const backupStatus = inspectBackupImagesStatus(manifest.entries);
  const hadRetiringMarker = hasRegularFile(resolveRetiringPath(manifest.backupDir));
  const cleanupDebt = hadRetiringMarker || backupStatus.presentCount < manifest.entries.length;
  // Step 1: Write `settled` inventory BEFORE retiring any manifest or root fence.
  try {
    assertBoundaryHeld?.();
    writeSettledInventoryJson(manifest, backupStatus, {
      cleanupDebt,
      ...(cleanupDebt
        ? {
            reason: hadRetiringMarker
              ? "Interrupted during owner backup retirement"
              : "One or more backup files missing at sealed settlement",
          }
        : {}),
    });
  } catch (error) {
    const reason = formatErrorMessage(error);
    if (reason.startsWith("HOLD:")) {
      throw error;
    }
    throw new Error(
      `HOLD: Failed to publish settled backup inventory in ${manifest.backupDir} (${reason}). Manifests, restoring fence, and remaining backup files are preserved.`,
      { cause: error },
    );
  }
  // Step 2: Remove inner manifest BEFORE retiring root fence and top manifest so an
  // inner-manifest EIO leaves both the root fence and top manifest intact in a named HOLD.
  const innerManifestPath = resolveInnerManifestPath(manifest.backupDir);
  try {
    assertBoundaryHeld?.();
    fs.rmSync(innerManifestPath, { force: true });
    fsyncPath(manifest.backupDir, true);
  } catch (error) {
    const reason = formatErrorMessage(error);
    if (reason.startsWith("HOLD:")) {
      throw error;
    }
    throw new Error(
      `HOLD: Failed to remove inner manifest ${innerManifestPath} (${reason}). Root fence, top manifest, settled inventory, and remaining backups in ${manifest.backupDir} are preserved.`,
      { cause: error },
    );
  }
  // Step 3: Remove root restoring fence BEFORE removing top manifest so a root-fence EIO
  // leaves the top manifest discoverable while admission stays fenced.
  const rootRestoring = resolveStateDirRestoringPath(resolvedStateDir);
  try {
    assertBoundaryHeld?.();
    fs.rmSync(rootRestoring, { force: true });
    fsyncPath(resolvedStateDir, true);
  } catch (error) {
    const reason = formatErrorMessage(error);
    if (reason.startsWith("HOLD:")) {
      throw error;
    }
    throw new Error(
      `HOLD: Failed to retire restoring fence ${rootRestoring} (${reason}). Top manifest and backups in ${manifest.backupDir} are preserved so recovery remains discoverable.`,
      { cause: error },
    );
  }
  // Step 4: Remove inner transient markers (restoring/committing/retiring).
  try {
    assertBoundaryHeld?.();
    fs.rmSync(resolveRestoringPath(manifest.backupDir), { force: true });
    fs.rmSync(resolveCommittingPath(manifest.backupDir), { force: true });
    fs.rmSync(resolveRetiringPath(manifest.backupDir), { force: true });
    fsyncPath(manifest.backupDir, true);
  } catch (error) {
    const reason = formatErrorMessage(error);
    if (reason.startsWith("HOLD:")) {
      throw error;
    }
    throw new Error(
      `HOLD: Failed to remove transient markers in ${manifest.backupDir} (${reason}). Top manifest and backups are preserved so settlement remains retryable.`,
      { cause: error },
    );
  }
  // Step 5: Remove top manifest LAST.
  const topManifestPath = resolveManifestPath(resolvedStateDir);
  try {
    assertBoundaryHeld?.();
    fs.rmSync(topManifestPath, { force: true });
    fsyncPath(resolvedStateDir, true);
  } catch (error) {
    const reason = formatErrorMessage(error);
    if (reason.startsWith("HOLD:")) {
      throw error;
    }
    throw new Error(
      `HOLD: Failed to remove top manifest ${topManifestPath} (${reason}). Settled inventory and backups in ${manifest.backupDir} are preserved so settlement remains retryable.`,
      { cause: error },
    );
  }
  log.info(
    `Settled sealed paired upgrade ${manifest.runId} for admission (${backupStatus.presentCount}/${backupStatus.items.length} backup files present, ${backupStatus.verifiedCount}/${backupStatus.items.length} verified in ${manifest.backupDir}${cleanupDebt ? "; CLEANUP DEBT recorded" : ""}; see settled inventory for offline disposition).`,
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
  if (classifyMarkerPath(resolveStateDirRestoringPath(resolvedStateDir)) !== "absent") {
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
  // Prove Linux process incarnation BEFORE creating `backupDir` so non-Linux or
  // unprovable-incarnation calls fail closed with zero filesystem side effects!
  const ownerProcessInstanceId = getCurrentSqliteOpenGateProcessInstanceId();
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

type NonTrialPairRollbackState =
  | { kind: "none" }
  | { kind: "pre-commit"; backupDir: string; pairPaths: string }
  | { kind: "ambiguous"; backupDir: string; pairPaths: string }
  | { kind: "sealed"; backupDir: string; pairPaths: string }
  | { kind: "hold"; backupDir: string; pairPaths: string; reason: string };

function classifyNonTrialPairRollbackState(stateDir: string): NonTrialPairRollbackState {
  const resolvedStateDir = path.resolve(stateDir);
  const manifest = readPairRollbackManifest(resolvedStateDir);
  if (!manifest) {
    const rootRestoring = resolveStateDirRestoringPath(resolvedStateDir);
    if (classifyMarkerPath(rootRestoring) !== "absent") {
      return {
        kind: "hold",
        backupDir: resolvedStateDir,
        pairPaths: resolvedStateDir,
        reason: `HOLD: Standalone restoring fence ${PAIR_ROLLBACK_STATE_DIR_RESTORING_NAME} is present in ${resolvedStateDir} without a rollback manifest. Activation stays stopped; follow ${MANUAL_OFFLINE_RECOVERY_DOC}.`,
      };
    }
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

function inspectNonTrialPairRollbackCleanupDebt(stateDir: string): string | undefined {
  const resolvedStateDir = path.resolve(stateDir);
  let entries: string[];
  try {
    entries = fs.readdirSync(resolvedStateDir);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return undefined;
    }
    return `HOLD: CLEANUP DEBT: Cannot inspect ${resolvedStateDir} for half-retired paired upgrade archives (${formatErrorMessage(error)}).`;
  }
  const debtDetails: string[] = [];
  for (const name of entries.toSorted()) {
    if (!name.startsWith(PAIR_ROLLBACK_DIR_PREFIX)) {
      continue;
    }
    const candidateRunId = name.slice(PAIR_ROLLBACK_DIR_PREFIX.length);
    if (!UUID_RE.test(candidateRunId)) {
      continue;
    }
    const candidateDir = path.join(resolvedStateDir, name);
    const dirStat = fs.lstatSync(candidateDir, { throwIfNoEntry: false });
    if (!dirStat?.isDirectory() || dirStat.isSymbolicLink()) {
      continue;
    }
    const retiringPresent = classifyMarkerPath(resolveRetiringPath(candidateDir)) !== "absent";
    const settledPath = resolveSettledPath(candidateDir);
    const settledClass = classifyMarkerPath(settledPath);
    if (retiringPresent) {
      debtDetails.push(
        `${candidateDir} (interrupted during backup retirement; retiring marker present)`,
      );
      continue;
    }
    if (settledClass === "malformed") {
      debtDetails.push(`${candidateDir} (malformed settled inventory)`);
      continue;
    }
    if (settledClass === "regular") {
      try {
        const parsed = JSON.parse(fs.readFileSync(settledPath, "utf8")) as {
          cleanupDebt?: boolean;
          presentCount?: number;
          verifiedCount?: number;
          totalCount?: number;
          reason?: string;
        };
        if (parsed.cleanupDebt === true) {
          debtDetails.push(
            `${candidateDir} (partial-retirement cleanup debt: ${parsed.presentCount ?? "?"}/${parsed.totalCount ?? "?"} present, ${parsed.verifiedCount ?? "?"}/${parsed.totalCount ?? "?"} verified${parsed.reason ? `; ${parsed.reason}` : ""})`,
          );
        }
      } catch {
        debtDetails.push(`${candidateDir} (unreadable settled inventory)`);
      }
      continue;
    }
    // No `settled` inventory: if the directory still contains any archive files (e.g. killed
    // mid-retirement after manifests were removed), surface it as CLEANUP DEBT!
    let innerFiles: string[];
    try {
      innerFiles = fs.readdirSync(candidateDir).toSorted();
    } catch {
      debtDetails.push(`${candidateDir} (unreadable archive directory)`);
      continue;
    }
    if (innerFiles.length > 0) {
      debtDetails.push(
        `${candidateDir} (half-retired archive with no settled inventory; remaining files: ${innerFiles.join(", ")})`,
      );
    }
  }
  if (debtDetails.length === 0) {
    return undefined;
  }
  return `HOLD: CLEANUP DEBT: Half-retired paired state upgrade archive(s) detected: ${debtDetails.join("; ")}. The committed live database pair was not rolled back; reconcile and retire the remaining archive files offline per ${MANUAL_OFFLINE_RECOVERY_DOC}.`;
}

export function inspectPendingNonTrialPairRollbackHold(stateDir: string): string | undefined {
  const classified = classifyNonTrialPairRollbackState(stateDir);
  if (classified.kind === "hold") {
    return classified.reason;
  }
  if (classified.kind === "ambiguous" || classified.kind === "pre-commit") {
    return `HOLD: Unsettled paired state upgrade detected in ${classified.backupDir} (pair: ${classified.pairPaths}; state=${classified.kind}). In-product automated restore is disabled for this pilot; stop and inhibit relaunch of ALL state-directory users (Gateway, Doctor, CLI, worker hosts, native apps) and follow the manual offline recovery procedure in ${MANUAL_OFFLINE_RECOVERY_DOC}.`;
  }
  return inspectNonTrialPairRollbackCleanupDebt(stateDir);
}

export async function restoreNonTrialPairRollback(
  stateDir: string,
  log: { info: (message: string) => void; warn?: (message: string) => void },
): Promise<boolean> {
  const resolvedStateDir = path.resolve(stateDir);
  const manifest = readPairRollbackManifest(resolvedStateDir);
  if (!manifest) {
    const rootRestoring = resolveStateDirRestoringPath(resolvedStateDir);
    if (classifyMarkerPath(rootRestoring) !== "absent") {
      throw new Error(
        `HOLD: Standalone restoring fence ${PAIR_ROLLBACK_STATE_DIR_RESTORING_NAME} is present in ${resolvedStateDir} without a rollback manifest. Activation stays stopped; follow ${MANUAL_OFFLINE_RECOVERY_DOC}.`,
      );
    }
    const unrelatedPending = listPendingSqliteInodeOpenGateReleaseKeys();
    if (unrelatedPending.length > 0) {
      log.warn?.(
        `Unrelated pending SQLite open-gate releases remain tracked for retry (${unrelatedPending.join(", ")}); not blocking ${resolvedStateDir}.`,
      );
    }
    return false;
  }
  // Validate all markers and commit state BEFORE draining any pending open-gate releases
  // or touching any on-disk receipt so refused HOLD paths have zero side effects.
  const damagedMarkerReason = findDamagedMarkerReason(
    manifest.backupDir,
    manifest.runId,
    resolvedStateDir,
  );
  if (damagedMarkerReason) {
    throw new Error(
      `HOLD: Damaged paired state upgrade record in ${manifest.backupDir}: ${damagedMarkerReason}. Refusing restore or cleanup with manifests and pre-upgrade images preserved; see ${MANUAL_OFFLINE_RECOVERY_DOC}.`,
    );
  }
  if (hasRegularFile(resolveCommitRejectedPath(manifest.backupDir))) {
    throw new Error(
      `HOLD: Paired state upgrade commit in ${manifest.backupDir} was rejected after publication. Activation stays stopped with manifests and pre-upgrade images preserved; follow ${MANUAL_OFFLINE_RECOVERY_DOC}.`,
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
        `HOLD: Paired upgrade committed record in ${manifest.backupDir} is unreadable or does not match the captured pair. Activation stays stopped with manifests and pre-upgrade images preserved.`,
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
        `HOLD: Paired upgrade committed record in ${manifest.backupDir} lacks durable post-verification proof (commit-verified). Activation stays stopped with manifests and pre-upgrade images preserved.`,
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
        `HOLD: Paired upgrade committed record in ${manifest.backupDir} lacks durable seal-verified proof (seal-verified). Activation stays stopped with manifests and pre-upgrade images preserved.`,
      );
    }
    if (
      !committedRecordsAgree(verified, postVerified) ||
      !committedRecordsAgree(verified, sealVerified)
    ) {
      throw new Error(
        `HOLD: Contradictory paired state upgrade commit records in ${manifest.backupDir}: committed, commit-verified, and seal-verified payloads disagree. Refusing cleanup with manifests and pre-upgrade images preserved.`,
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
    // BEFORE draining any pending releases or closing handles.
    assertOwnerProcessExitedForSealedCleanup(manifest.ownerProcessInstanceId, manifest.backupDir);
    const neededIdentities: Array<{ dev: bigint; ino: bigint }> = [...liveIdentities.values()];
    retryPendingSqliteInodeOpenGateReleases(neededIdentities);
    const remainingPending = listPendingSqliteInodeOpenGateReleaseKeys();
    if (remainingPending.length > 0) {
      log.warn?.(
        `Unrelated pending SQLite open-gate releases remain tracked for retry (${remainingPending.join(", ")}); proceeding with ${resolvedStateDir}.`,
      );
    }
    assertSqliteInodesNotFencedInProcess([...liveIdentities.values()]);
    assertNoOtherProcessHoldsTargetInodes(manifest.entries);
    await closeStateDirScopedDatabaseHandlesAsync(resolvedStateDir, manifest.entries);
    const boundary = acquireStateDirPairBoundaryExclusive(resolvedStateDir);
    try {
      boundary.assertHeld();
      // Re-establish durability and verify both live DBs independently before settling.
      verifyCommittedLiveDatabasePair(
        sealVerified.entries,
        {
          requireExactCommittedBytes: isAmbiguousCommitRun(manifest.backupDir),
        },
        boundary.token,
      );
      for (const entry of manifest.entries) {
        boundary.assertHeld();
        fsyncPath(entry.physicalLive);
        fsyncPath(path.dirname(entry.physicalLive), true);
      }
      fsyncPath(manifest.backupDir, true);
      // Pair-bound `committed` + `commit-verified` + `seal-verified` match and owning process
      // has exited: settle pending manifests for admission while RETAINING backup images on disk.
      settleSealedManifestRetainingBackups(
        resolvedStateDir,
        manifest,
        log,
        committedIdentities,
        boundary.assertHeld,
      );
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
  const pairPaths = manifest.entries.map((entry) => entry.live).join(", ");
  throw new Error(
    `HOLD: Unsettled paired state upgrade detected in ${manifest.backupDir} (pair: ${pairPaths}). In-product live pair replacement is disabled for this pilot; activation stays stopped with manifests, markers, and pre-upgrade images preserved. Stop and inhibit relaunch of ALL state-directory users and follow ${MANUAL_OFFLINE_RECOVERY_DOC}.`,
  );
}

export function completeNonTrialPairRollback(
  rollback: NonTrialPairRollback | undefined,
  log?: { warn?: (message: string) => void },
): void {
  if (!rollback) {
    return;
  }
  const resolvedStateDir = path.resolve(rollback.stateDir);
  // Validate exact owning process incarnation and marker integrity BEFORE taking locks or writing.
  assertOwnerMatchesCurrentProcess(
    rollback.manifest.ownerProcessInstanceId,
    rollback.manifest.backupDir,
  );
  const damagedMarkerReason = findDamagedMarkerReason(
    rollback.manifest.backupDir,
    rollback.manifest.runId,
    resolvedStateDir,
  );
  if (damagedMarkerReason) {
    throw new Error(
      `HOLD: Damaged paired state upgrade record in ${rollback.manifest.backupDir}: ${damagedMarkerReason}. Refusing completion with manifests and pre-upgrade images preserved; see ${MANUAL_OFFLINE_RECOVERY_DOC}.`,
    );
  }
  const expectedIdentities = assertLiveDestinationsMatch(rollback.manifest.entries);
  const exclusiveBoundary = acquireStateDirPairBoundaryExclusive(resolvedStateDir);
  let openGate: { token: symbol; release: () => void };
  try {
    openGate = acquireSqliteInodeExclusiveOpenGate([...expectedIdentities.values()]);
  } catch (error) {
    exclusiveBoundary.release();
    throw error;
  }
  try {
    const verifiedIdentities = commitRunDurably(resolvedStateDir, rollback.manifest, log, {
      exclusiveBoundary,
      openGate,
      expectedIdentities,
    });
    cleanupCommittedRunBestEffort(
      resolvedStateDir,
      rollback.manifest,
      log,
      "Paired state upgrade completed",
      verifiedIdentities,
      exclusiveBoundary.assertHeld,
    );
  } finally {
    try {
      openGate.release();
    } finally {
      exclusiveBoundary.release();
    }
  }
}

export function formatPairRollbackFailure(migrationError: unknown, restoreError: unknown): Error {
  return new Error(
    `Paired state upgrade failed (${formatErrorMessage(migrationError)}) and automatic rollback also failed (${formatErrorMessage(restoreError)}). Activation stays stopped; preserve the state directory and restore a verified backup.`,
    { cause: migrationError },
  );
}
