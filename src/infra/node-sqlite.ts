// Opens SQLite files through the native-runtime and database-admission owners.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { threadId } from "node:worker_threads";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getSqliteRuntimeCapabilities } from "./bun-sqlite-library.js";
import { hasErrnoCode } from "./errno.js";
import { registerNodeSqliteDisposeCallback } from "./kysely-sync-cache-state.js";
import { rememberSqliteBusyTimeout } from "./sqlite-busy-timeout.js";
import {
  bindSqliteDatabaseAdmission,
  prepareSqliteDatabaseAdmission,
} from "./sqlite-database-admission.js";
import { requireNodeSqlite } from "./sqlite-native-runtime.js";
import { registerSqliteReaderConnection } from "./sqlite-reader-lifecycle.js";
import { trackSqliteSchema } from "./sqlite-schema-facts.js";
import { beginSqliteExclusiveTransaction } from "./sqlite-staging-token.js";

export {
  captureSqliteNativeRuntimeAdmission,
  installSqliteNativeRuntimeAdmission,
  requireNodeSqlite,
  supportsNodeSqliteExtensionLoading,
  supportsNodeSqliteJsonb,
} from "./sqlite-native-runtime.js";

// Unqualified runtimes cannot confirm native disposal until the owning worker exits.
export let bunSqliteNativeCleanupPending = false;

type NodeSqliteDatabaseOptions = ConstructorParameters<
  typeof import("node:sqlite").DatabaseSync
>[1];

export function resolveSqliteFilesystemPath(pathname: string): string {
  if (process.platform !== "win32") {
    return pathname;
  }
  // Node's fs APIs normalize long paths, but node:sqlite passes filesystem
  // names directly to SQLite's Windows VFS.
  return path.toNamespacedPath(path.resolve(pathname));
}

export function resolveNodeSqliteLocation(location: string): string {
  if (location === "" || location === ":memory:" || location.startsWith("file:")) {
    return location;
  }
  return resolveSqliteFilesystemPath(location);
}

/** Preserve native Windows path prefixes before adding SQLite URI parameters. */
function resolveSqliteFileUriPath(pathname: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    const namespacedPath = path.win32.toNamespacedPath(path.win32.resolve(pathname));
    // SQLite separates the query before decoding the Windows namespace prefix.
    return `file:${encodeURIComponent(namespacedPath)}`;
  }
  return pathToFileURL(path.resolve(pathname)).href;
}

/**
 * Read a WAL database without writing its shared-memory index: no reader mark, no
 * index rebuild. SQLite reads the WAL itself when no live writer keeps the index valid.
 */
export function resolveReadOnlyShmSqliteFileUri(
  pathname: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return `${resolveSqliteFileUriPath(pathname, platform)}?mode=ro&readonly_shm=1`;
}

/** Open an existing writable database without SQLite's create-if-missing flag. */
export function resolveExistingSqliteFileUri(
  pathname: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return `${resolveSqliteFileUriPath(pathname, platform)}?mode=rw`;
}

/** Build an immutable SQLite URI without losing the Windows long-path namespace. */
export function resolveImmutableSqliteFileUri(
  pathname: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return `${resolveSqliteFileUriPath(pathname, platform)}?mode=ro&immutable=1`;
}

// Process-wide (shared across module copies via Symbol.for AND across
// node:worker_threads isolates in the same PID via O_CREAT|O_EXCL lockfiles)
// (dev, ino) exclusive-open gate used during paired upgrade commit.
const EXCLUSIVE_INODE_OPEN_GATES_KEY = Symbol.for("openclaw.sqlite.exclusiveInodeOpenGates");
const PENDING_GATE_RELEASES_KEY = Symbol.for("openclaw.sqlite.pendingGateReleases");
const PENDING_GATE_MUTEX_RELEASES_KEY = Symbol.for("openclaw.sqlite.pendingGateMutexReleases");
const STATE_DIR_PAIR_BOUNDARIES_KEY = Symbol.for("openclaw.sqlite.stateDirPairBoundaries");

export const PAIR_ROLLBACK_STATE_DIR_RESTORING_NAME = ".upgrade-pair-rollback-restoring";
const PAIR_BOUNDARY_DB_NAME = ".openclaw-pair-boundary.sqlite";

type StateDirBoundarySlot = {
  boundaryPath: string;
  db: import("node:sqlite").DatabaseSync | undefined;
  identity: { dev: bigint; ino: bigint } | undefined;
  sharedCount: number;
  exclusiveToken: symbol | undefined;
};

function getStateDirPairBoundaries(): Map<string, StateDirBoundarySlot> {
  return resolveGlobalSingleton(
    STATE_DIR_PAIR_BOUNDARIES_KEY,
    () => new Map<string, StateDirBoundarySlot>(),
  );
}

function resolveCanonicalStateDirForBoundary(stateDir: string): string {
  const resolved = path.resolve(stateDir);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Derive the owning OpenClaw `stateDir` for canonical shared-state (`<stateDir>/state/openclaw.sqlite`)
 * and agent (`<stateDir>/agents/<agentId>/agent/openclaw-agent.sqlite`) databases.
 * Returns `undefined` for backup snapshots, temp DBs, or unrelated SQLite files.
 */
function resolveOpenClawStateDirFromSqlitePath(fsPath: string): string | undefined {
  const resolved = path.resolve(fsPath);
  const base = path.basename(resolved);
  if (base === "openclaw.sqlite") {
    const parent = path.dirname(resolved);
    if (path.basename(parent) === "state") {
      return resolveCanonicalStateDirForBoundary(path.dirname(parent));
    }
    return undefined;
  }
  if (base === "openclaw-agent.sqlite") {
    const agentDir = path.dirname(resolved);
    if (path.basename(agentDir) !== "agent") {
      return undefined;
    }
    const agentIdDir = path.dirname(agentDir);
    const agentsDir = path.dirname(agentIdDir);
    if (path.basename(agentsDir) === "agents") {
      return resolveCanonicalStateDirForBoundary(path.dirname(agentsDir));
    }
    return undefined;
  }
  return undefined;
}

function ensureBoundaryDatabaseInitialized(boundaryPath: string): void {
  if (fs.lstatSync(boundaryPath, { throwIfNoEntry: false })) {
    return;
  }
  const tmpPath = `${boundaryPath}.init-${randomUUID()}`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.closeSync(fd);
    fd = undefined;
    const sqlite = requireNodeSqlite();
    const db = new sqlite.DatabaseSync(tmpPath, { timeout: 2000 });
    try {
      db.exec(
        "CREATE TABLE IF NOT EXISTS boundary (id INTEGER PRIMARY KEY); INSERT INTO boundary(id) VALUES (1) ON CONFLICT(id) DO NOTHING;",
      );
    } finally {
      try {
        db.close();
      } catch {
        // Best-effort close after one-time initialization.
      }
    }
    try {
      fs.linkSync(tmpPath, boundaryPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") {
        throw error;
      }
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

function assertBoundaryFileIdentityAndJournalMode(
  boundaryPath: string,
  expected?: { dev: bigint; ino: bigint },
): { dev: bigint; ino: bigint } {
  const stat = fs.lstatSync(boundaryPath, { bigint: true, throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(
      `SQLite pair boundary file ${boundaryPath} is missing or not a regular file; refusing boundary lock.`,
    );
  }
  if (expected) {
    if (stat.dev !== expected.dev || stat.ino !== expected.ino) {
      throw new Error(
        `SQLite pair boundary file ${boundaryPath} inode mismatch during locking (expected ${expected.dev}:${expected.ino}, got ${stat.dev}:${stat.ino}); refusing boundary lock.`,
      );
    }
    // Never open+close `boundaryPath` AFTER locking: on Linux, closing any fd to the same
    // inode releases POSIX fcntl locks held by this process!
    return { dev: stat.dev, ino: stat.ino };
  }
  // Pre-lock check: SQLite file format header bytes 18 and 19 encode write/read journal
  // version (2 = WAL). BEGIN EXCLUSIVE does not exclude WAL readers, so reject WAL mode.
  if (stat.size >= 20n) {
    const fd = fs.openSync(boundaryPath, "r");
    try {
      const header = Buffer.allocUnsafe(20);
      const n = fs.readSync(fd, header, 0, 20, 0);
      if (n >= 20 && (header[18] === 2 || header[19] === 2)) {
        throw new Error(
          `SQLite pair boundary file ${boundaryPath} uses WAL journal mode; refusing boundary lock.`,
        );
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  return { dev: stat.dev, ino: stat.ino };
}

function openBoundaryDatabaseForShared(boundaryPath: string): {
  db: import("node:sqlite").DatabaseSync;
  identity: { dev: bigint; ino: bigint };
} {
  ensureBoundaryDatabaseInitialized(boundaryPath);
  const identity = assertBoundaryFileIdentityAndJournalMode(boundaryPath);
  const sqlite = requireNodeSqlite();
  return {
    db: new sqlite.DatabaseSync(boundaryPath, { readOnly: true, timeout: 0 }),
    identity,
  };
}

function openBoundaryDatabaseForExclusive(boundaryPath: string): {
  db: import("node:sqlite").DatabaseSync;
  identity: { dev: bigint; ino: bigint };
} {
  ensureBoundaryDatabaseInitialized(boundaryPath);
  const identity = assertBoundaryFileIdentityAndJournalMode(boundaryPath);
  const sqlite = requireNodeSqlite();
  return {
    db: new sqlite.DatabaseSync(boundaryPath, { timeout: 0 }),
    identity,
  };
}

function assertStateDirNotRestoring(stateDir: string): void {
  const restoringPath = path.join(stateDir, PAIR_ROLLBACK_STATE_DIR_RESTORING_NAME);
  const stat = fs.lstatSync(restoringPath, { throwIfNoEntry: false });
  if (stat) {
    throw new Error(
      `HOLD: Paired state upgrade restore is in progress or was interrupted in ${stateDir} (${PAIR_ROLLBACK_STATE_DIR_RESTORING_NAME} present). Refusing database admission until attended offline recovery completes.`,
    );
  }
}

function acquireStateDirPairBoundaryShared(
  stateDir: string,
  exclusiveBoundaryToken?: symbol,
  readOnly?: boolean,
): { release: () => void } {
  const canonicalDir = resolveCanonicalStateDirForBoundary(stateDir);
  const boundaries = getStateDirPairBoundaries();
  const boundaryPath = path.join(canonicalDir, PAIR_BOUNDARY_DB_NAME);
  let slot = boundaries.get(canonicalDir);
  if (!slot) {
    slot = {
      boundaryPath,
      db: undefined,
      identity: undefined,
      sharedCount: 0,
      exclusiveToken: undefined,
    };
    boundaries.set(canonicalDir, slot);
  }
  if (slot.exclusiveToken !== undefined) {
    if (exclusiveBoundaryToken !== undefined && slot.exclusiveToken === exclusiveBoundaryToken) {
      return { release: () => {} };
    }
    throw new Error(
      `SQLite state directory ${canonicalDir} is exclusively locked for paired upgrade restore. Refusing database admission until restore completes.`,
    );
  }
  if (slot.sharedCount === 0) {
    if (!fs.existsSync(canonicalDir)) {
      return { release: () => {} };
    }
    let opened: {
      db: import("node:sqlite").DatabaseSync;
      identity: { dev: bigint; ino: bigint };
    };
    try {
      opened = openBoundaryDatabaseForShared(boundaryPath);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (readOnly && /readonly|read-only|EACCES|EROFS/iu.test(msg)) {
        assertStateDirNotRestoring(canonicalDir);
        return { release: () => {} };
      }
      throw new Error(
        `SQLite state directory ${canonicalDir} is exclusively locked by an active paired upgrade restore in another process (${msg}).`,
        { cause: error },
      );
    }
    const { db, identity } = opened;
    try {
      // Acquire OS-kernel POSIX F_RDLCK (SHARED) lock for the lifetime of open handles.
      db.exec("BEGIN");
      db.prepare("SELECT id FROM boundary").get();
      // Verify the boundary pathname still points to the exact locked inode and rollback mode.
      assertBoundaryFileIdentityAndJournalMode(boundaryPath, identity);
      // Check durable restoring marker UNDER the held shared lock (zero TOCTOU window!).
      assertStateDirNotRestoring(canonicalDir);
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure when transaction never started.
      }
      try {
        db.close();
      } catch {
        // Best-effort close.
      }
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.startsWith("HOLD:")) {
        throw error;
      }
      throw new Error(
        `SQLite state directory ${canonicalDir} is exclusively locked by an active paired upgrade restore in another process (${msg}).`,
        { cause: error },
      );
    }
    slot.db = db;
    slot.identity = identity;
  } else {
    if (slot.identity) {
      assertBoundaryFileIdentityAndJournalMode(boundaryPath, slot.identity);
    }
    assertStateDirNotRestoring(canonicalDir);
  }
  slot.sharedCount += 1;
  let released = false;
  return {
    release: () => {
      if (released) {
        return;
      }
      released = true;
      slot.sharedCount = Math.max(0, slot.sharedCount - 1);
      if (slot.sharedCount === 0 && slot.exclusiveToken === undefined && slot.db) {
        const dbToClose = slot.db;
        slot.db = undefined;
        slot.identity = undefined;
        try {
          dbToClose.exec("COMMIT");
        } catch {
          // Best-effort end of shared read transaction.
        }
        try {
          dbToClose.close();
        } catch {
          // Best-effort close.
        }
      }
    },
  };
}

/**
 * Acquire OS-kernel EXCLUSIVE (POSIX F_WRLCK) ownership of the state directory's paired
 * upgrade boundary. Fails immediately if ANY other OS process (Gateway, Doctor, CLI reader,
 * worker pool, or non-Gateway writer) or any local handle in this process holds a shared or
 * exclusive boundary lock.
 */
export function acquireStateDirPairBoundaryExclusive(stateDir: string): {
  token: symbol;
  assertHeld: () => void;
  release: () => void;
} {
  const canonicalDir = resolveCanonicalStateDirForBoundary(stateDir);
  const boundaries = getStateDirPairBoundaries();
  const boundaryPath = path.join(canonicalDir, PAIR_BOUNDARY_DB_NAME);
  let slot = boundaries.get(canonicalDir);
  if (!slot) {
    slot = {
      boundaryPath,
      db: undefined,
      identity: undefined,
      sharedCount: 0,
      exclusiveToken: undefined,
    };
    boundaries.set(canonicalDir, slot);
  }
  if (slot.exclusiveToken !== undefined) {
    throw new Error(
      `Cannot acquire exclusive paired-restore boundary for ${canonicalDir}: another restore already holds exclusive custody in this process.`,
    );
  }
  if (slot.sharedCount > 0) {
    throw new Error(
      `Cannot acquire exclusive paired-restore boundary for ${canonicalDir}: ${slot.sharedCount} open SQLite handle(s) remain active in this process.`,
    );
  }
  let opened: {
    db: import("node:sqlite").DatabaseSync;
    identity: { dev: bigint; ino: bigint };
  };
  try {
    opened = openBoundaryDatabaseForExclusive(boundaryPath);
  } catch (error) {
    throw new Error(
      `Cannot acquire exclusive paired-restore boundary for ${canonicalDir}: another process holds an open database handle or exclusive boundary lock (${error instanceof Error ? error.message : String(error)}).`,
      { cause: error },
    );
  }
  const { db, identity } = opened;
  try {
    beginSqliteExclusiveTransaction(db);
    // Verify the boundary pathname still points to the exact locked inode and rollback mode.
    assertBoundaryFileIdentityAndJournalMode(boundaryPath, identity);
  } catch (error) {
    try {
      db.close();
    } catch {
      // Best-effort close.
    }
    throw new Error(
      `Cannot acquire exclusive paired-restore boundary for ${canonicalDir}: another process holds an open database handle or exclusive boundary lock (${error instanceof Error ? error.message : String(error)}).`,
      { cause: error },
    );
  }
  const token = Symbol("state-dir-pair-boundary-exclusive");
  slot.db = db;
  slot.identity = identity;
  slot.exclusiveToken = token;
  let released = false;
  return {
    token,
    assertHeld: () => {
      if (released || slot.exclusiveToken !== token || !slot.identity) {
        throw new Error(
          `HOLD: Exclusive SQLite pair boundary for ${canonicalDir} is no longer held; refusing further paired operation.`,
        );
      }
      try {
        assertBoundaryFileIdentityAndJournalMode(boundaryPath, slot.identity);
      } catch (error) {
        throw new Error(
          `HOLD: Exclusive SQLite pair boundary for ${canonicalDir} lost path/inode identity (${error instanceof Error ? error.message : String(error)}). Refusing to continue or recreate boundary.`,
          { cause: error },
        );
      }
    },
    release: () => {
      if (released) {
        return;
      }
      released = true;
      if (slot.exclusiveToken === token) {
        slot.exclusiveToken = undefined;
      }
      const dbToClose = slot.db;
      slot.db = undefined;
      slot.identity = undefined;
      if (dbToClose) {
        try {
          dbToClose.exec("COMMIT");
        } catch {
          // Best-effort commit.
        }
        try {
          dbToClose.close();
        } catch {
          // Best-effort close.
        }
      }
    },
  };
}

function getExclusiveInodeOpenGates(): Map<string, symbol> {
  return resolveGlobalSingleton(EXCLUSIVE_INODE_OPEN_GATES_KEY, () => new Map<string, symbol>());
}

function getPendingGateReleases(): Map<string, () => void> {
  return resolveGlobalSingleton(PENDING_GATE_RELEASES_KEY, () => new Map<string, () => void>());
}

function getPendingGateMutexReleases(): Map<string, { key: string; retry: () => void }> {
  return resolveGlobalSingleton(
    PENDING_GATE_MUTEX_RELEASES_KEY,
    () => new Map<string, { key: string; retry: () => void }>(),
  );
}

function retryPendingGateMutexRelease(mutexPath: string): void {
  const pendingMutex = getPendingGateMutexReleases();
  const record = pendingMutex.get(mutexPath);
  if (!record) {
    return;
  }
  record.retry();
}

/**
 * Retry previously failed gate and mutex releases in this process. When `identities` is
 * supplied, only retries pending releases for those specific `(dev, ino)` keys so a
 * persistent fault on one directory's inode does not block recovery of an unrelated directory.
 */
export function retryPendingSqliteInodeOpenGateReleases(
  identities?: ReadonlyArray<{ dev: bigint; ino: bigint }>,
): void {
  const pending = getPendingGateReleases();
  const pendingMutex = getPendingGateMutexReleases();
  const filterKeys = identities
    ? new Set(identities.map((id) => `${id.dev}:${id.ino}`))
    : undefined;
  let firstError: Error | undefined;
  // Drain pending mutex releases FIRST so subsequent gate releases can acquire their mutex.
  for (const [, record] of Array.from(pendingMutex.entries())) {
    if (filterKeys && !filterKeys.has(record.key)) {
      continue;
    }
    try {
      record.retry();
    } catch (error) {
      firstError ??= error instanceof Error ? error : new Error(String(error));
    }
  }
  const gateKeys = filterKeys ? Array.from(filterKeys) : Array.from(pending.keys());
  for (const key of gateKeys) {
    const retry = pending.get(key);
    if (!retry) {
      continue;
    }
    try {
      retry();
    } catch (error) {
      firstError ??= error instanceof Error ? error : new Error(String(error));
    }
  }
  if (firstError !== undefined) {
    throw firstError;
  }
}

export function listPendingSqliteInodeOpenGateReleaseKeys(): string[] {
  const keys = new Set<string>(getPendingGateReleases().keys());
  for (const record of getPendingGateMutexReleases().values()) {
    keys.add(record.key);
  }
  return Array.from(keys);
}

let cachedProcessInstanceId: string | undefined;

function resolveProcessInstanceId(): string {
  if (cachedProcessInstanceId) {
    return cachedProcessInstanceId;
  }
  if (process.platform !== "linux") {
    throw new Error(
      `SQLite exclusive open gate requires Linux /proc/self/stat process incarnation proof; refusing unproven PID-only gate on ${process.platform}.`,
    );
  }
  let statText: string;
  try {
    statText = fs.readFileSync("/proc/self/stat", "utf8");
  } catch (error) {
    throw new Error(
      `Cannot prove Linux process incarnation from /proc/self/stat; refusing to derive a PID-only SQLite open-gate name.`,
      { cause: error },
    );
  }
  const closeParen = statText.lastIndexOf(")");
  const fields =
    closeParen >= 0
      ? statText
          .slice(closeParen + 2)
          .trim()
          .split(/\s+/u)
      : [];
  const startTicks = fields[19];
  if (!startTicks || !/^\d+$/u.test(startTicks)) {
    throw new Error(
      `Cannot parse Linux process start ticks from /proc/self/stat; refusing to derive a PID-only SQLite open-gate name.`,
    );
  }
  // Field 22 in /proc/self/stat is process start time in clock ticks since boot (index 19
  // after ") "). Shared across all worker_threads in this process and distinct within the
  // same Linux PID namespace and boot epoch (assuming standard boot-cleared os.tmpdir()).
  cachedProcessInstanceId = `${process.pid}-${startTicks}`;
  return cachedProcessInstanceId;
}

export function getCurrentSqliteOpenGateProcessInstanceId(): string {
  return resolveProcessInstanceId();
}

function formatExclusiveOpenGateLockFilename(
  processInstanceId: string,
  dev: bigint,
  ino: bigint,
): string {
  return `.openclaw-sqlite-open-gate-${processInstanceId}-${dev}-${ino}.lock`;
}

let cachedProcessGateDir: string | undefined;

/**
 * Resolve one process-wide gate directory shared by every thread/worker in this PID,
 * immune to per-worker `process.env.TMPDIR` overrides, unreadable procfs fallbacks,
 * and `process.chdir()` on relative paths:
 * - On Linux: reads `/proc/self/environ` (fails closed if unreadable — NEVER falls back
 *   to `/tmp` so no worker can split onto a different directory). Uses `TMPDIR` only when
 *   it is an absolute path (`path.normalize(value)`); otherwise uses `"/tmp"` deterministically
 *   for every worker in this process.
 * - On non-Linux: uses `os.tmpdir()`.
 */
function resolveProcessWideGateDirectory(): string {
  if (cachedProcessGateDir) {
    return cachedProcessGateDir;
  }
  if (process.platform === "linux") {
    let envText: string;
    try {
      envText = fs.readFileSync("/proc/self/environ", "utf8");
    } catch (error) {
      throw new Error(
        "Cannot read /proc/self/environ to prove process-wide SQLite open-gate directory; refusing to derive a fallback gate path.",
        { cause: error },
      );
    }
    for (const entry of envText.split("\0")) {
      if (entry.startsWith("TMPDIR=")) {
        const value = entry.slice("TMPDIR=".length).trim();
        if (value.length > 0 && path.isAbsolute(value)) {
          cachedProcessGateDir = path.normalize(value);
          return cachedProcessGateDir;
        }
        break;
      }
    }
    cachedProcessGateDir = "/tmp";
    return cachedProcessGateDir;
  }
  cachedProcessGateDir = os.tmpdir();
  return cachedProcessGateDir;
}

function resolveExclusiveOpenGateLockPath(dev: bigint, ino: bigint): string {
  return path.join(
    resolveProcessWideGateDirectory(),
    formatExclusiveOpenGateLockFilename(resolveProcessInstanceId(), dev, ino),
  );
}

type OwnedGateLockEntry = {
  key: string;
  lockPath: string;
  lockDev: bigint;
  lockIno: bigint;
  claimPath?: string;
};

function writeAllToFdSync(fd: number, payload: Buffer): void {
  let offset = 0;
  while (offset < payload.length) {
    const written = fs.writeSync(fd, payload, offset, payload.length - offset);
    if (written <= 0) {
      throw new Error(
        `Short write while writing SQLite open-gate receipt (${offset}/${payload.length} bytes).`,
      );
    }
    offset += written;
  }
}

type MutexHolderReceipt = {
  processInstanceId: string;
  workerThreadId: string;
  tid: string;
  tidStartTicks: string;
};

type OwnedMutexEntry = {
  mutexPath: string;
  mutexDev: bigint;
  mutexIno: bigint;
  claimPath?: string;
};

function readCurrentLinuxThreadIdentity(): { tid: string; tidStartTicks: string } | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  try {
    const statText = fs.readFileSync("/proc/thread-self/stat", "utf8");
    const openParen = statText.indexOf(" (");
    const closeParen = statText.lastIndexOf(")");
    if (openParen <= 0 || closeParen < 0) {
      return undefined;
    }
    const tid = statText.slice(0, openParen).trim();
    const fields = statText
      .slice(closeParen + 2)
      .trim()
      .split(/\s+/u);
    const tidStartTicks = fields[19];
    if (tid && /^\d+$/u.test(tid) && tidStartTicks && /^\d+$/u.test(tidStartTicks)) {
      return { tid, tidStartTicks };
    }
  } catch {
    // /proc/thread-self/stat unavailable.
  }
  return undefined;
}

function formatMutexHolderReceipt(): string {
  const procId = resolveProcessInstanceId();
  const linuxThread = readCurrentLinuxThreadIdentity();
  return `${procId}:${threadId}:${linuxThread?.tid ?? ""}:${linuxThread?.tidStartTicks ?? ""}\n`;
}

function parseMutexHolderReceipt(raw: string): MutexHolderReceipt | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const parts = trimmed.split(":");
  if (parts.length < 4) {
    return undefined;
  }
  const [processInstanceId, workerThreadId, tid, tidStartTicks] = parts;
  if (!processInstanceId || !workerThreadId) {
    return undefined;
  }
  return {
    processInstanceId,
    workerThreadId,
    tid: tid ?? "",
    tidStartTicks: tidStartTicks ?? "",
  };
}

function formatHolderDiagnostic(holderDesc: string): string {
  const parsed = parseMutexHolderReceipt(holderDesc);
  if (parsed && parsed.processInstanceId !== resolveProcessInstanceId()) {
    return `holder=${holderDesc} (foreign-process leftover for ${parsed.processInstanceId}, current=${resolveProcessInstanceId()}; foreign leftovers are never removed)`;
  }
  return `holder=${holderDesc}`;
}

function removeOwnedMutexFile(entry: OwnedMutexEntry): void {
  if (!entry.claimPath) {
    const preCheck = fs.lstatSync(entry.mutexPath, { bigint: true, throwIfNoEntry: false });
    if (!preCheck) {
      return;
    }
    if (preCheck.dev !== entry.mutexDev || preCheck.ino !== entry.mutexIno) {
      return;
    }
    const nextClaim = `${entry.mutexPath}.mutex-releasing-${randomUUID()}`;
    try {
      fs.renameSync(entry.mutexPath, nextClaim);
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        return;
      }
      throw error;
    }
    entry.claimPath = nextClaim;
  }
  const claimPath = entry.claimPath;
  const claimed = fs.lstatSync(claimPath, { bigint: true, throwIfNoEntry: false });
  if (!claimed) {
    entry.claimPath = undefined;
    return;
  }
  if (claimed.dev !== entry.mutexDev || claimed.ino !== entry.mutexIno) {
    try {
      fs.linkSync(claimPath, entry.mutexPath);
    } catch (error) {
      if (!hasErrnoCode(error, "EEXIST")) {
        throw error;
      }
      const existing = fs.lstatSync(entry.mutexPath, { bigint: true, throwIfNoEntry: false });
      if (!existing || existing.dev !== claimed.dev || existing.ino !== claimed.ino) {
        throw error;
      }
    }
    fs.rmSync(claimPath, { force: true });
    entry.claimPath = undefined;
    return;
  }
  fs.rmSync(claimPath, { force: true });
  entry.claimPath = undefined;
}

function readHolderDescriptionBestEffort(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf8").trim() || "empty";
  } catch {
    return "unknown";
  }
}

function withGatePathMutex<T>(lockPath: string, key: string, fn: () => T): T {
  const mutexPath = `${lockPath}.mutex`;
  const privateMutexPath = `${mutexPath}.mutex-attempt-${randomUUID()}`;
  let mutexDev: bigint;
  let mutexIno: bigint;
  let privateFd: number | undefined;
  try {
    privateFd = fs.openSync(privateMutexPath, "wx", 0o600);
    try {
      const st = fs.fstatSync(privateFd, { bigint: true });
      mutexDev = st.dev;
      mutexIno = st.ino;
      writeAllToFdSync(privateFd, Buffer.from(formatMutexHolderReceipt(), "utf8"));
    } finally {
      // Clear fd BEFORE calling closeSync so a delayed EIO never retries close on a
      // descriptor number the OS may already have released/reused.
      const fdToClose = privateFd;
      privateFd = undefined;
      if (fdToClose !== undefined) {
        fs.closeSync(fdToClose);
      }
    }
    const deadline = Date.now() + 5_000;
    for (;;) {
      retryPendingGateMutexRelease(mutexPath);
      try {
        fs.linkSync(privateMutexPath, mutexPath);
        break;
      } catch (error) {
        if (hasErrnoCode(error, "EEXIST")) {
          // Never remove another holder's mutex by timeout, age, or procfs probe.
          // If a worker exited while holding it, refuse with path + holder + obligation
          // until the owning OS process exits and a fresh process starts.
          if (Date.now() >= deadline) {
            const holderDesc = readHolderDescriptionBestEffort(mutexPath);
            throw new Error(
              `Timed out waiting for SQLite open-gate mutex ${mutexPath} (${formatHolderDiagnostic(holderDesc)}). Mutex was NOT removed; stop and restart the owning OpenClaw process to clear a dead worker's fence.`,
              { cause: error },
            );
          }
          try {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
          } catch {
            // SharedArrayBuffer unavailable; fall back to immediate retry.
          }
          continue;
        }
        throw error;
      }
    }
  } finally {
    try {
      fs.rmSync(privateMutexPath, { force: true });
    } catch (cleanupError) {
      console.warn(
        `[openclaw] Failed to remove private SQLite open-gate mutex staging file ${privateMutexPath}; orphan staging file remains for cleanup: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
    }
  }

  const ownedMutex: OwnedMutexEntry = {
    mutexPath,
    mutexDev,
    mutexIno,
  };
  const pendingMutex = getPendingGateMutexReleases();
  let fnThrew = false;
  let result!: T;
  let mutexRemoveError: Error | undefined;
  try {
    result = fn();
  } catch (error) {
    fnThrew = true;
    throw error;
  } finally {
    try {
      removeOwnedMutexFile(ownedMutex);
      pendingMutex.delete(mutexPath);
    } catch (rmError) {
      pendingMutex.set(mutexPath, {
        key,
        retry: () => {
          removeOwnedMutexFile(ownedMutex);
          pendingMutex.delete(mutexPath);
        },
      });
      if (fnThrew) {
        console.warn(
          `[openclaw] Failed to remove SQLite open-gate mutex ${mutexPath} after error; mutex cleanup retained as retryable obligation for ${key}: ${rmError instanceof Error ? rmError.message : String(rmError)}`,
        );
      } else {
        mutexRemoveError = rmError instanceof Error ? rmError : new Error(String(rmError));
      }
    }
  }
  if (mutexRemoveError !== undefined) {
    throw mutexRemoveError;
  }
  return result;
}

function removeOwnedGateLockfile(entry: OwnedGateLockEntry): void {
  // If a prior attempt already claimed `entry.lockPath` to `entry.claimPath` and then
  // failed during `rmSync` or `linkSync` restoration, retry THAT EXACT `claimPath`
  // rather than generating a new claim name and abandoning the original claim file.
  if (!entry.claimPath) {
    // Serialize identity check + atomic move against every acquirer in this process
    // (including worker_threads isolates) via the process-scoped O_EXCL mutex file so
    // no successor can publish between `lstatSync` and `renameSync`.
    withGatePathMutex(entry.lockPath, entry.key, () => {
      const preCheck = fs.lstatSync(entry.lockPath, { bigint: true, throwIfNoEntry: false });
      if (!preCheck) {
        return;
      }
      if (preCheck.dev !== entry.lockDev || preCheck.ino !== entry.lockIno) {
        return;
      }
      const nextClaim = `${entry.lockPath}.releasing-${randomUUID()}`;
      try {
        fs.renameSync(entry.lockPath, nextClaim);
      } catch (error) {
        if (hasErrnoCode(error, "ENOENT")) {
          return;
        }
        throw error;
      }
      entry.claimPath = nextClaim;
    });
    if (!entry.claimPath) {
      retryPendingGateMutexRelease(`${entry.lockPath}.mutex`);
      return;
    }
  }
  const claimPath = entry.claimPath;
  const claimed = fs.lstatSync(claimPath, { bigint: true, throwIfNoEntry: false });
  if (!claimed) {
    entry.claimPath = undefined;
    retryPendingGateMutexRelease(`${entry.lockPath}.mutex`);
    return;
  }
  if (claimed.dev !== entry.lockDev || claimed.ino !== entry.lockIno) {
    // Foreign file occupies `claimPath`: restore it to `entry.lockPath` BEFORE unlinking
    // `claimPath`. If a prior retry already restored it and then failed on `rmSync`,
    // `linkSync` returns `EEXIST` — accept that ONLY when `entry.lockPath` proves to be
    // the exact `(claimed.dev, claimed.ino)` inode, never a different successor.
    withGatePathMutex(entry.lockPath, entry.key, () => {
      try {
        fs.linkSync(claimPath, entry.lockPath);
      } catch (error) {
        if (!hasErrnoCode(error, "EEXIST")) {
          throw error;
        }
        const existing = fs.lstatSync(entry.lockPath, { bigint: true, throwIfNoEntry: false });
        if (!existing || existing.dev !== claimed.dev || existing.ino !== claimed.ino) {
          throw error;
        }
      }
    });
    fs.rmSync(claimPath, { force: true });
    entry.claimPath = undefined;
    retryPendingGateMutexRelease(`${entry.lockPath}.mutex`);
    return;
  }
  fs.rmSync(claimPath, { force: true });
  entry.claimPath = undefined;
  retryPendingGateMutexRelease(`${entry.lockPath}.mutex`);
}

export function acquireSqliteInodeExclusiveOpenGate(
  identities: ReadonlyArray<{ dev: bigint; ino: bigint }>,
): { token: symbol; release: () => void } {
  const exclusiveInodeOpenGates = getExclusiveInodeOpenGates();
  const pendingReleases = getPendingGateReleases();
  const token = Symbol("sqlite-inode-exclusive-open-gate");
  const unique = new Map<string, { dev: bigint; ino: bigint; lockPath: string }>();
  for (const id of identities) {
    const key = `${id.dev}:${id.ino}`;
    if (!unique.has(key)) {
      unique.set(key, {
        dev: id.dev,
        ino: id.ino,
        lockPath: resolveExclusiveOpenGateLockPath(id.dev, id.ino),
      });
    }
  }
  const ordered = [...unique.entries()].toSorted(([a], [b]) => a.localeCompare(b));
  // Drain any retryable failed mutex or gate releases for the requested inodes before acquiring.
  for (const [key, entry] of ordered) {
    try {
      retryPendingGateMutexRelease(`${entry.lockPath}.mutex`);
      const retry = pendingReleases.get(key);
      if (retry) {
        retry();
      }
    } catch (retryError) {
      const holderDesc = readHolderDescriptionBestEffort(entry.lockPath);
      throw new Error(
        `SQLite exclusive open gate ${entry.lockPath} for inode ${key} has a retained pending release obligation that failed to retry (${formatHolderDiagnostic(holderDesc)}): ${retryError instanceof Error ? retryError.message : String(retryError)}`,
        { cause: retryError },
      );
    }
  }
  const acquired: OwnedGateLockEntry[] = [];
  try {
    for (const [key, entry] of ordered) {
      if (exclusiveInodeOpenGates.has(key)) {
        const holderDesc = readHolderDescriptionBestEffort(entry.lockPath);
        throw new Error(
          `SQLite exclusive open gate ${entry.lockPath} is already held for inode ${key} in this process (${formatHolderDiagnostic(holderDesc)}). Gate was NOT removed because holder liveness could not be ruled out.`,
        );
      }
      // Prepare the receipt on an attempt-unique PRIVATE path FIRST (openSync -> fstatSync ->
      // writeSync -> closeSync). If ANY of those steps fails (EIO/ENOSPC), `entry.lockPath`
      // was never created, so it can neither strand our own fence nor touch a successor's!
      const privatePath = `${entry.lockPath}.attempt-${randomUUID()}`;
      let lockDev = 0n;
      let lockIno = 0n;
      let privateFd: number | undefined;
      let publishedCanonical = false;
      try {
        privateFd = fs.openSync(privatePath, "wx", 0o600);
        try {
          const lockStat = fs.fstatSync(privateFd, { bigint: true });
          lockDev = lockStat.dev;
          lockIno = lockStat.ino;
          writeAllToFdSync(privateFd, Buffer.from(formatMutexHolderReceipt(), "utf8"));
        } finally {
          const fdToClose = privateFd;
          privateFd = undefined;
          if (fdToClose !== undefined) {
            fs.closeSync(fdToClose);
          }
        }
        // Atomically publish to the canonical lockPath via POSIX link(2) under the
        // process-scoped mutex (serializes with any concurrent cleanup across isolates).
        withGatePathMutex(entry.lockPath, key, () => {
          try {
            fs.linkSync(privatePath, entry.lockPath);
            publishedCanonical = true;
          } catch (error) {
            if (hasErrnoCode(error, "EEXIST")) {
              const holderDesc = readHolderDescriptionBestEffort(entry.lockPath);
              throw new Error(
                `SQLite exclusive open gate ${entry.lockPath} is already held for inode ${key} in this process (${formatHolderDiagnostic(holderDesc)}). Gate was NOT removed; stop and restart the owning OpenClaw process if its holder thread exited.`,
                { cause: error },
              );
            }
            throw error;
          }
        });
      } catch (pubError) {
        // If `linkSync(privatePath, entry.lockPath)` succeeded BEFORE `withGatePathMutex`
        // threw (e.g. one-shot EIO removing `<lockPath>.mutex`), record `owned` in `acquired`
        // so the outer unwind removes or tracks BOTH the canonical gate and the mutex!
        if (publishedCanonical) {
          acquired.push({
            key,
            lockPath: entry.lockPath,
            lockDev,
            lockIno,
          });
        }
        throw pubError;
      } finally {
        try {
          fs.rmSync(privatePath, { force: true });
        } catch (cleanupError) {
          console.warn(
            `[openclaw] Failed to remove private SQLite open-gate staging file ${privatePath}; orphan staging file remains for cleanup (does not fence canonical gate ${entry.lockPath}): ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          );
        }
      }
      const owned: OwnedGateLockEntry = {
        key,
        lockPath: entry.lockPath,
        lockDev,
        lockIno,
      };
      let registeredInAcquired = false;
      try {
        exclusiveInodeOpenGates.set(key, token);
        acquired.push(owned);
        registeredInAcquired = true;
      } catch (stepError) {
        if (!registeredInAcquired) {
          if (exclusiveInodeOpenGates.get(key) === token) {
            exclusiveInodeOpenGates.delete(key);
          }
          try {
            removeOwnedGateLockfile(owned);
          } catch {
            // Preserve primary acquisition error during partial unwind.
          }
        }
        throw stepError;
      }
    }
  } catch (error) {
    for (const entry of acquired) {
      try {
        removeOwnedGateLockfile(entry);
        if (exclusiveInodeOpenGates.get(entry.key) === token) {
          exclusiveInodeOpenGates.delete(entry.key);
        }
      } catch {
        // Retain retryable ownership for any entry whose unwind failed.
        pendingReleases.set(entry.key, () => {
          removeOwnedGateLockfile(entry);
          if (exclusiveInodeOpenGates.get(entry.key) === token) {
            exclusiveInodeOpenGates.delete(entry.key);
          }
          pendingReleases.delete(entry.key);
        });
      }
    }
    throw error;
  }
  const remaining = new Set<OwnedGateLockEntry>(acquired);
  const releaseEntry = (entry: OwnedGateLockEntry): void => {
    removeOwnedGateLockfile(entry);
    if (exclusiveInodeOpenGates.get(entry.key) === token) {
      exclusiveInodeOpenGates.delete(entry.key);
    }
    remaining.delete(entry);
    pendingReleases.delete(entry.key);
  };
  return {
    token,
    release() {
      let firstError: Error | undefined;
      for (const entry of Array.from(remaining)) {
        try {
          releaseEntry(entry);
        } catch (error) {
          pendingReleases.set(entry.key, () => releaseEntry(entry));
          firstError ??= error instanceof Error ? error : new Error(String(error));
        }
      }
      if (firstError !== undefined) {
        throw firstError;
      }
    },
  };
}

function resolveFilesystemPathFromSqliteLocation(resolvedLocation: string): string | undefined {
  if (resolvedLocation === "" || resolvedLocation === ":memory:") {
    return undefined;
  }
  if (resolvedLocation.startsWith("file:")) {
    const queryIdx = resolvedLocation.indexOf("?");
    const hashIdx = resolvedLocation.indexOf("#");
    const cutIdx =
      queryIdx >= 0 && hashIdx >= 0
        ? Math.min(queryIdx, hashIdx)
        : queryIdx >= 0
          ? queryIdx
          : hashIdx;
    const baseUri = cutIdx >= 0 ? resolvedLocation.slice(0, cutIdx) : resolvedLocation;
    try {
      return fileURLToPath(baseUri);
    } catch {
      return undefined;
    }
  }
  return resolvedLocation;
}

function assertSqliteInodeOpenGateAllowed(
  resolvedLocation: string,
  exclusiveOpenGateToken?: symbol,
): void {
  const fsPath = resolveFilesystemPathFromSqliteLocation(resolvedLocation);
  if (!fsPath) {
    return;
  }
  const stat = fs.statSync(fsPath, { bigint: true, throwIfNoEntry: false });
  if (!stat) {
    return;
  }
  const key = `${stat.dev}:${stat.ino}`;
  const exclusiveInodeOpenGates = getExclusiveInodeOpenGates();
  const holder = exclusiveInodeOpenGates.get(key);
  if (holder && holder === exclusiveOpenGateToken) {
    return;
  }
  if (process.platform !== "linux") {
    if (holder) {
      throw new Error(
        `SQLite database ${resolvedLocation} is fenced by an active exclusive commit gate (dev=${stat.dev}, ino=${stat.ino}).`,
      );
    }
    return;
  }
  const lockPath = resolveExclusiveOpenGateLockPath(stat.dev, stat.ino);
  const mutexPath = `${lockPath}.mutex`;
  const hasPendingRelease =
    getPendingGateReleases().has(key) || getPendingGateMutexReleases().has(mutexPath);
  const pendingSuffix = hasPendingRelease
    ? `; retained pending gate release obligation is active for ${key} (retry required)`
    : "";
  if (holder || fs.existsSync(lockPath)) {
    const holderDesc = readHolderDescriptionBestEffort(lockPath);
    throw new Error(
      `SQLite database ${resolvedLocation} is fenced by an active exclusive commit gate ${lockPath} (dev=${stat.dev}, ino=${stat.ino}, ${formatHolderDiagnostic(holderDesc)}${pendingSuffix}). Gate was NOT removed; stop and restart the owning OpenClaw process if its holder thread exited.`,
    );
  }
  if (fs.existsSync(mutexPath)) {
    const holderDesc = readHolderDescriptionBestEffort(mutexPath);
    throw new Error(
      `SQLite database ${resolvedLocation} is fenced by an active open-gate mutex ${mutexPath} (dev=${stat.dev}, ino=${stat.ino}, ${formatHolderDiagnostic(holderDesc)}${pendingSuffix}). Mutex was NOT removed; stop and restart the owning OpenClaw process if its holder thread exited.`,
    );
  }
}

/**
 * Refuse paired rollback replacement if any target inode is currently fenced in this process
 * (active gate, stranded dead-worker gate, or active/stranded mutex), before closing handles
 * or touching live database files.
 */
export function assertSqliteInodesNotFencedInProcess(
  identities: ReadonlyArray<{ dev: bigint; ino: bigint }>,
): void {
  const exclusiveInodeOpenGates = getExclusiveInodeOpenGates();
  for (const id of identities) {
    const key = `${id.dev}:${id.ino}`;
    const lockPath = resolveExclusiveOpenGateLockPath(id.dev, id.ino);
    const mutexPath = `${lockPath}.mutex`;
    if (exclusiveInodeOpenGates.has(key) || fs.existsSync(lockPath)) {
      const holderDesc = readHolderDescriptionBestEffort(lockPath);
      throw new Error(
        `Refusing paired restore while SQLite exclusive open gate ${lockPath} is active for inode ${key} (${formatHolderDiagnostic(holderDesc)}). Gate was NOT removed; stop and restart the owning OpenClaw process before running attended recovery.`,
      );
    }
    if (fs.existsSync(mutexPath)) {
      const holderDesc = readHolderDescriptionBestEffort(mutexPath);
      throw new Error(
        `Refusing paired restore while SQLite open-gate mutex ${mutexPath} is active for inode ${key} (${formatHolderDiagnostic(holderDesc)}). Mutex was NOT removed; stop and restart the owning OpenClaw process before running attended recovery.`,
      );
    }
  }
}

/** Open node:sqlite through OpenClaw's runtime and filesystem-location boundary. */
export function openNodeSqliteDatabase(
  location: string,
  options?: NodeSqliteDatabaseOptions,
  expectedAdmissionIdentity?: string,
  exclusiveOpenGateToken?: symbol,
  exclusiveBoundaryToken?: symbol,
): import("node:sqlite").DatabaseSync {
  const sqlite = requireNodeSqlite();
  // Callers may pass file: URIs or already-namespaced paths from specialized
  // resolvers; location normalization must remain idempotent for those forms.
  const resolvedLocation = resolveNodeSqliteLocation(location);
  const fsPath = resolveFilesystemPathFromSqliteLocation(resolvedLocation);
  const boundaryStateDir = fsPath ? resolveOpenClawStateDirFromSqlitePath(fsPath) : undefined;
  let sharedBoundary: { release: () => void } | undefined;
  if (options?.open !== false) {
    assertSqliteInodeOpenGateAllowed(resolvedLocation, exclusiveOpenGateToken);
    if (boundaryStateDir) {
      sharedBoundary = acquireStateDirPairBoundaryShared(
        boundaryStateDir,
        exclusiveBoundaryToken,
        options?.readOnly === true,
      );
    }
  }
  let database: import("node:sqlite").DatabaseSync;
  try {
    const identity =
      options?.open === false
        ? undefined
        : prepareSqliteDatabaseAdmission(resolvedLocation, { create: options?.readOnly !== true });
    if (
      options?.open !== false &&
      expectedAdmissionIdentity !== undefined &&
      identity !== expectedAdmissionIdentity
    ) {
      throw new Error("SQLite staging database changed before native open");
    }
    database = new sqlite.DatabaseSync(resolvedLocation, options ?? {});
    if (database.isOpen) {
      try {
        bindSqliteDatabaseAdmission(database, identity);
      } catch (error) {
        database.close();
        throw error;
      }
    }
  } catch (error) {
    sharedBoundary?.release();
    sharedBoundary = undefined;
    throw error;
  }
  const releaseBoundary = () => {
    sharedBoundary?.release();
    sharedBoundary = undefined;
  };
  const origClose = database.close.bind(database);
  database.close = () => {
    try {
      return origClose();
    } finally {
      releaseBoundary();
    }
  };
  const origDispose: unknown = Reflect.get(database, Symbol.dispose);
  if (typeof origDispose === "function") {
    Reflect.set(database, Symbol.dispose, () => {
      try {
        Reflect.apply(origDispose, database, []);
      } finally {
        releaseBoundary();
      }
    });
  }
  database.open = () => {
    assertSqliteInodeOpenGateAllowed(resolvedLocation, exclusiveOpenGateToken);
    const nextBoundary = boundaryStateDir
      ? acquireStateDirPairBoundaryShared(
          boundaryStateDir,
          exclusiveBoundaryToken,
          options?.readOnly === true,
        )
      : undefined;
    try {
      const reopenedIdentity = prepareSqliteDatabaseAdmission(resolvedLocation, {
        create: options?.readOnly !== true,
      });
      if (
        expectedAdmissionIdentity !== undefined &&
        reopenedIdentity !== expectedAdmissionIdentity
      ) {
        throw new Error("SQLite staging database changed before native open");
      }
      sqlite.DatabaseSync.prototype.open.call(database);
      try {
        bindSqliteDatabaseAdmission(database, reopenedIdentity);
      } catch (error) {
        origClose();
        throw error;
      }
      sharedBoundary?.release();
      sharedBoundary = nextBoundary;
    } catch (error) {
      nextBoundary?.release();
      throw error;
    }
  };
  // Schema tracking must precede the statement-cache authorizer wrapper.
  trackSqliteSchema(
    database,
    {
      DatabaseSync: sqlite.DatabaseSync,
      StatementSync: sqlite.StatementSync,
    },
    options?.readOnly !== true,
  );
  if (database.isOpen && options?.timeout !== undefined) {
    rememberSqliteBusyTimeout(database, Math.max(0, options.timeout));
  }
  if (!getSqliteRuntimeCapabilities().explicitSqliteCloseReleasesNativeResources) {
    registerNodeSqliteDisposeCallback(database, () => {
      bunSqliteNativeCleanupPending = true;
    });
  }
  registerSqliteReaderConnection(database);
  return database;
}
