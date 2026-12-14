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
  if (process.platform === "linux") {
    try {
      const statText = fs.readFileSync("/proc/self/stat", "utf8");
      const closeParen = statText.lastIndexOf(")");
      if (closeParen >= 0) {
        // Field 22 in /proc/self/stat is process start time in clock ticks since boot
        // (index 19 after ") "). Identical across all worker_threads in this process,
        // and strictly distinct after any restart even if the OS/container reuses our PID.
        const fields = statText
          .slice(closeParen + 2)
          .trim()
          .split(/\s+/u);
        const startTicks = fields[19];
        if (startTicks && /^\d+$/u.test(startTicks)) {
          cachedProcessInstanceId = `${process.pid}-${startTicks}`;
          return cachedProcessInstanceId;
        }
      }
    } catch {
      // Fall back to PID-only key when /proc/self/stat is unavailable.
    }
  }
  cachedProcessInstanceId = String(process.pid);
  return cachedProcessInstanceId;
}

function resolveExclusiveOpenGateLockPath(dev: bigint, ino: bigint): string {
  return path.join(
    os.tmpdir(),
    `.openclaw-sqlite-open-gate-${resolveProcessInstanceId()}-${dev}-${ino}.lock`,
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

/**
 * Positively confirm that `/proc/self/task/<selfTid>/stat` is readable and matches our own
 * `/proc/thread-self/stat` start ticks before trusting `ENOENT`/`ESRCH` on another TID as death.
 * Prevents restricted/hidden/unmounted procfs views from being mistaken for an exited thread.
 */
function isCurrentLinuxProcTaskTreeVisible(): boolean {
  const self = readCurrentLinuxThreadIdentity();
  if (!self) {
    return false;
  }
  try {
    const statText = fs.readFileSync(`/proc/self/task/${self.tid}/stat`, "utf8");
    const closeParen = statText.lastIndexOf(")");
    if (closeParen < 0) {
      return false;
    }
    const fields = statText
      .slice(closeParen + 2)
      .trim()
      .split(/\s+/u);
    return fields[19] === self.tidStartTicks;
  } catch {
    return false;
  }
}

/**
 * Kernel-verify whether a differing `processInstanceId` (`<pid>-<startTicks>` or `<pid>`)
 * belongs to a provably dead process incarnation. Never trusts a string mismatch alone.
 */
function isDifferentProcessInstanceProvablyDead(holderProcessInstanceId: string): boolean {
  const dashIdx = holderProcessInstanceId.indexOf("-");
  const pidStr = dashIdx >= 0 ? holderProcessInstanceId.slice(0, dashIdx) : holderProcessInstanceId;
  const holderStartTicks = dashIdx >= 0 ? holderProcessInstanceId.slice(dashIdx + 1) : "";
  if (!pidStr || !/^\d+$/u.test(pidStr)) {
    return false;
  }
  const pid = Number(pidStr);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  if (process.platform === "linux") {
    // Positively verify `/proc/self/stat` is readable before trusting `/proc/<pid>/stat` ENOENT.
    try {
      fs.readFileSync("/proc/self/stat", "utf8");
    } catch {
      return false;
    }
    try {
      const statText = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = statText.lastIndexOf(")");
      if (closeParen < 0) {
        return false;
      }
      const fields = statText
        .slice(closeParen + 2)
        .trim()
        .split(/\s+/u);
      const state = fields[0];
      const startTicks = fields[19];
      if (state === "Z" || state === "X") {
        return true;
      }
      if (
        holderStartTicks &&
        /^\d+$/u.test(holderStartTicks) &&
        startTicks &&
        /^\d+$/u.test(startTicks) &&
        startTicks !== holderStartTicks
      ) {
        return true;
      }
      return false;
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ESRCH")) {
        return true;
      }
      // EACCES/EPERM (e.g. hidepid=2) -> unprovable, never reclaim.
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return hasErrnoCode(error, "ESRCH");
  }
}

/**
 * Returns true ONLY when the holder's incarnation is kernel-provably dead (never on age/timeout):
 * - Different `processInstanceId`: confirmed dead via kernel lookup (`/proc/<pid>/stat` with
 *   positive `/proc/self/stat` visibility, or `process.kill(pid, 0)` -> `ESRCH` on non-Linux).
 * - Same `processInstanceId` on Linux: `/proc/self/task/<tid>/stat` returns `ENOENT`/`ESRCH`
 *   AFTER positively confirming our own `/proc/self/task/<selfTid>/stat` is visible, OR its
 *   `startTicks` differs (TID reused by a newer incarnation), OR its kernel state is `'Z'`/`'X'`.
 */
function isMutexHolderProvablyDead(holder: MutexHolderReceipt): boolean {
  if (holder.processInstanceId !== resolveProcessInstanceId()) {
    return isDifferentProcessInstanceProvablyDead(holder.processInstanceId);
  }
  if (
    process.platform === "linux" &&
    holder.tid &&
    /^\d+$/u.test(holder.tid) &&
    holder.tidStartTicks &&
    /^\d+$/u.test(holder.tidStartTicks)
  ) {
    try {
      const statText = fs.readFileSync(`/proc/self/task/${holder.tid}/stat`, "utf8");
      const closeParen = statText.lastIndexOf(")");
      if (closeParen < 0) {
        return false;
      }
      const fields = statText
        .slice(closeParen + 2)
        .trim()
        .split(/\s+/u);
      const state = fields[0];
      const startTicks = fields[19];
      if (!startTicks || !/^\d+$/u.test(startTicks)) {
        return false;
      }
      if (startTicks !== holder.tidStartTicks || state === "Z" || state === "X") {
        return true;
      }
      return false;
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ESRCH")) {
        // Only treat ENOENT/ESRCH as thread death after positively confirming our own
        // task entry is visible in `/proc/self/task`.
        return isCurrentLinuxProcTaskTreeVisible();
      }
      return false;
    }
  }
  return false;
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

function tryReclaimDeadMutexHolder(mutexPath: string): boolean {
  // Serialize concurrent reclaimers via an exclusive O_EXCL reclaim token so two contenders
  // can never race to rename a live replacement that published after one reclaimer sampled.
  const reclaimLockPath = `${mutexPath}.reclaim-lock`;
  let reclaimLockFd: number | undefined;
  try {
    reclaimLockFd = fs.openSync(reclaimLockPath, "wx", 0o600);
  } catch (error) {
    if (hasErrnoCode(error, "EEXIST")) {
      return false;
    }
    return false;
  }
  try {
    const fdToClose = reclaimLockFd;
    reclaimLockFd = undefined;
    fs.closeSync(fdToClose);

    const preCheck = fs.lstatSync(mutexPath, { bigint: true, throwIfNoEntry: false });
    if (!preCheck) {
      return true;
    }
    let raw: string;
    try {
      raw = fs.readFileSync(mutexPath, "utf8");
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        return true;
      }
      return false;
    }
    const parsed = parseMutexHolderReceipt(raw);
    if (!parsed || !isMutexHolderProvablyDead(parsed)) {
      return false;
    }
    // Re-verify pathname still points to the exact dead-holder inode before renaming.
    const recheck = fs.lstatSync(mutexPath, { bigint: true, throwIfNoEntry: false });
    if (!recheck) {
      return true;
    }
    if (recheck.dev !== preCheck.dev || recheck.ino !== preCheck.ino) {
      return false;
    }
    const reclaimPath = `${mutexPath}.reclaim-${randomUUID()}`;
    try {
      fs.renameSync(mutexPath, reclaimPath);
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        return true;
      }
      return false;
    }
    const claimed = fs.lstatSync(reclaimPath, { bigint: true, throwIfNoEntry: false });
    if (!claimed) {
      return true;
    }
    if (claimed.dev !== preCheck.dev || claimed.ino !== preCheck.ino) {
      try {
        fs.linkSync(reclaimPath, mutexPath);
      } catch (error) {
        if (!hasErrnoCode(error, "EEXIST")) {
          throw error;
        }
        const existing = fs.lstatSync(mutexPath, { bigint: true, throwIfNoEntry: false });
        if (!existing || existing.dev !== claimed.dev || existing.ino !== claimed.ino) {
          throw error;
        }
      }
      fs.rmSync(reclaimPath, { force: true });
      return false;
    }
    fs.rmSync(reclaimPath, { force: true });
    return true;
  } finally {
    if (reclaimLockFd !== undefined) {
      try {
        fs.closeSync(reclaimLockFd);
      } catch {
        // Best-effort close before releasing reclaim token.
      }
    }
    try {
      fs.rmSync(reclaimLockPath, { force: true });
    } catch {
      // Best-effort cleanup of short-lived reclaim token.
    }
  }
}

/**
 * Reclaim a canonical `<lockPath>` ONLY when we already hold `<lockPath>.mutex` AND the
 * existing canonical lockfile's incarnation receipt is kernel-provably dead.
 */
function tryReclaimDeadCanonicalGateLocked(lockPath: string): boolean {
  const preCheck = fs.lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
  if (!preCheck) {
    return true;
  }
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return true;
    }
    return false;
  }
  const parsed = parseMutexHolderReceipt(raw);
  if (!parsed || !isMutexHolderProvablyDead(parsed)) {
    return false;
  }
  const reclaimPath = `${lockPath}.reclaim-${randomUUID()}`;
  try {
    fs.renameSync(lockPath, reclaimPath);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return true;
    }
    return false;
  }
  const claimed = fs.lstatSync(reclaimPath, { bigint: true, throwIfNoEntry: false });
  if (!claimed) {
    return true;
  }
  if (claimed.dev !== preCheck.dev || claimed.ino !== preCheck.ino) {
    try {
      fs.linkSync(reclaimPath, lockPath);
    } catch (error) {
      if (!hasErrnoCode(error, "EEXIST")) {
        throw error;
      }
      const existing = fs.lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
      if (!existing || existing.dev !== claimed.dev || existing.ino !== claimed.ino) {
        throw error;
      }
    }
    fs.rmSync(reclaimPath, { force: true });
    return false;
  }
  fs.rmSync(reclaimPath, { force: true });
  return true;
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
          // Enforce the 5-second deadline on EVERY retry iteration (including under churn).
          if (Date.now() >= deadline) {
            const holderDesc = readHolderDescriptionBestEffort(mutexPath);
            throw new Error(
              `Timed out waiting for SQLite open-gate mutex ${mutexPath} (holder=${holderDesc}). Mutex was NOT removed because holder liveness could not be ruled out; retry after holder finishes or perform an attended restart.`,
              { cause: error },
            );
          }
          if (tryReclaimDeadMutexHolder(mutexPath)) {
            continue;
          }
          if (Date.now() >= deadline) {
            const holderDesc = readHolderDescriptionBestEffort(mutexPath);
            throw new Error(
              `Timed out waiting for SQLite open-gate mutex ${mutexPath} (holder=${holderDesc}). Mutex was NOT removed because holder liveness could not be ruled out; retry after holder finishes or perform an attended restart.`,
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
    retryPendingGateMutexRelease(`${entry.lockPath}.mutex`);
    const retry = pendingReleases.get(key);
    if (retry) {
      retry();
    }
  }
  const acquired: OwnedGateLockEntry[] = [];
  try {
    for (const [key, entry] of ordered) {
      if (exclusiveInodeOpenGates.has(key)) {
        throw new Error(
          `SQLite exclusive open gate is already held for inode ${key} in this process.`,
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
              // If the existing canonical gate belongs to a kernel-provably-dead thread
              // incarnation, reclaim it under this mutex and retry publication once.
              if (tryReclaimDeadCanonicalGateLocked(entry.lockPath)) {
                try {
                  fs.linkSync(privatePath, entry.lockPath);
                  publishedCanonical = true;
                  return;
                } catch (retryError) {
                  if (hasErrnoCode(retryError, "EEXIST")) {
                    const holderDesc = readHolderDescriptionBestEffort(entry.lockPath);
                    throw new Error(
                      `SQLite exclusive open gate ${entry.lockPath} is already held for inode ${key} in this process (holder=${holderDesc}). Gate was NOT removed because holder liveness could not be ruled out.`,
                      { cause: retryError },
                    );
                  }
                  throw retryError;
                }
              }
              const holderDesc = readHolderDescriptionBestEffort(entry.lockPath);
              throw new Error(
                `SQLite exclusive open gate ${entry.lockPath} is already held for inode ${key} in this process (holder=${holderDesc}). Gate was NOT removed because holder liveness could not be ruled out.`,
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
  if (holder) {
    throw new Error(
      `SQLite database ${resolvedLocation} is fenced by an active exclusive commit gate (dev=${stat.dev}, ino=${stat.ino}).`,
    );
  }
  const lockPath = resolveExclusiveOpenGateLockPath(stat.dev, stat.ino);
  if (fs.existsSync(lockPath)) {
    const reclaimed = withGatePathMutex(lockPath, key, () =>
      tryReclaimDeadCanonicalGateLocked(lockPath),
    );
    if (reclaimed) {
      return;
    }
    const holderDesc = readHolderDescriptionBestEffort(lockPath);
    throw new Error(
      `SQLite database ${resolvedLocation} is fenced by an active exclusive commit gate ${lockPath} (dev=${stat.dev}, ino=${stat.ino}, holder=${holderDesc}). Gate was NOT removed because holder liveness could not be ruled out.`,
    );
  }
}

/** Open node:sqlite through OpenClaw's runtime and filesystem-location boundary. */
export function openNodeSqliteDatabase(
  location: string,
  options?: NodeSqliteDatabaseOptions,
  expectedAdmissionIdentity?: string,
  exclusiveOpenGateToken?: symbol,
): import("node:sqlite").DatabaseSync {
  const sqlite = requireNodeSqlite();
  // Callers may pass file: URIs or already-namespaced paths from specialized
  // resolvers; location normalization must remain idempotent for those forms.
  const resolvedLocation = resolveNodeSqliteLocation(location);
  if (options?.open !== false) {
    assertSqliteInodeOpenGateAllowed(resolvedLocation, exclusiveOpenGateToken);
  }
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
  const database = new sqlite.DatabaseSync(resolvedLocation, options ?? {});
  if (database.isOpen) {
    try {
      bindSqliteDatabaseAdmission(database, identity);
    } catch (error) {
      database.close();
      throw error;
    }
  }
  database.open = () => {
    assertSqliteInodeOpenGateAllowed(resolvedLocation, exclusiveOpenGateToken);
    const reopenedIdentity = prepareSqliteDatabaseAdmission(resolvedLocation, {
      create: options?.readOnly !== true,
    });
    if (expectedAdmissionIdentity !== undefined && reopenedIdentity !== expectedAdmissionIdentity) {
      throw new Error("SQLite staging database changed before native open");
    }
    sqlite.DatabaseSync.prototype.open.call(database);
    try {
      bindSqliteDatabaseAdmission(database, reopenedIdentity);
    } catch (error) {
      database.close();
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
