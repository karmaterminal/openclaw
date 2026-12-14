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
let cachedProcessInstanceProven = false;

function resolveProcessInstanceId(): string {
  if (cachedProcessInstanceId) {
    return cachedProcessInstanceId;
  }
  if (process.platform === "linux") {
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
    cachedProcessInstanceProven = true;
    return cachedProcessInstanceId;
  }
  cachedProcessInstanceId = String(process.pid);
  cachedProcessInstanceProven = false;
  return cachedProcessInstanceId;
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
 * immune to per-worker `process.env.TMPDIR` overrides. On Linux, `/proc/self/environ`
 * reflects the process-wide `execve(2)` environment (identical across all `worker_threads`
 * isolates regardless of worker-local `env` overrides), falling back to `"/tmp"`.
 */
function resolveProcessWideGateDirectory(): string {
  if (cachedProcessGateDir) {
    return cachedProcessGateDir;
  }
  if (process.platform === "linux") {
    try {
      const envText = fs.readFileSync("/proc/self/environ", "utf8");
      for (const entry of envText.split("\0")) {
        if (entry.startsWith("TMPDIR=")) {
          const value = entry.slice("TMPDIR=".length).trim();
          if (value.length > 0) {
            cachedProcessGateDir = path.resolve(value);
            return cachedProcessGateDir;
          }
        }
      }
      cachedProcessGateDir = "/tmp";
      return cachedProcessGateDir;
    } catch {
      cachedProcessGateDir = "/tmp";
      return cachedProcessGateDir;
    }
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

/**
 * Positively confirm that `/proc/self/task` is readable as a directory containing our own
 * verified TID AND omitting `targetTid` before trusting `ENOENT`/`ESRCH` on
 * `/proc/self/task/<targetTid>/stat` as thread death.
 */
function isTargetTidAbsentFromVisibleProcTaskDir(targetTid: string): boolean {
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
    if (fields[19] !== self.tidStartTicks) {
      return false;
    }
    const taskEntries = fs.readdirSync("/proc/self/task");
    return taskEntries.includes(self.tid) && !taskEntries.includes(targetTid);
  } catch {
    return false;
  }
}

/**
 * Returns true ONLY when the holder's incarnation is a kernel-provably-dead thread of THIS
 * process (never on age/timeout, and NEVER across processes — gate/mutex filenames are
 * already process-incarnation-scoped so foreign-process receipts are non-authoritative
 * litter and are never reclaimed, avoiding hidepid=2 false negatives):
 * - Same `processInstanceId` on Linux: `/proc/self/task/<tid>/stat` returns `ENOENT`/`ESRCH`
 *   AND `/proc/self/task` directory listing positively contains our own TID while omitting
 *   `holder.tid`, OR its `startTicks` differs (TID reused), OR its kernel state is `'Z'`/`'X'`.
 */
function isMutexHolderProvablyDead(holder: MutexHolderReceipt): boolean {
  const currentInstanceId = resolveProcessInstanceId();
  if (!cachedProcessInstanceProven || holder.processInstanceId !== currentInstanceId) {
    return false;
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
        // Require corroboration from `/proc/self/task` directory listing containing self
        // and omitting `holder.tid`.
        return isTargetTidAbsentFromVisibleProcTaskDir(holder.tid);
      }
      return false;
    }
  }
  return false;
}

function formatHolderDiagnostic(holderDesc: string): string {
  const parsed = parseMutexHolderReceipt(holderDesc);
  if (parsed && parsed.processInstanceId !== resolveProcessInstanceId()) {
    return `holder=${holderDesc} (foreign-process leftover for ${parsed.processInstanceId}, current=${resolveProcessInstanceId()}; foreign leftovers are never reclaimed across processes)`;
  }
  return `holder=${holderDesc}`;
}

function sweepDeadHolderPrivateResidue(lockPath: string, deadReceiptRaw: string): void {
  const deadParsed = parseMutexHolderReceipt(deadReceiptRaw);
  if (!deadParsed) {
    return;
  }
  const dir = path.dirname(lockPath);
  const base = path.basename(lockPath);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (
      !name.startsWith(`${base}.attempt-`) &&
      !name.startsWith(`${base}.releasing-`) &&
      !name.startsWith(`${base}.mutex.mutex-attempt-`) &&
      !name.startsWith(`${base}.mutex.mutex-releasing-`) &&
      !name.startsWith(`${base}.mutex.reclaim-lock.attempt-`)
    ) {
      continue;
    }
    const candidate = path.join(dir, name);
    try {
      const content = fs.readFileSync(candidate, "utf8");
      const parsed = parseMutexHolderReceipt(content);
      if (
        parsed &&
        parsed.processInstanceId === deadParsed.processInstanceId &&
        parsed.tid === deadParsed.tid &&
        parsed.tidStartTicks === deadParsed.tidStartTicks
      ) {
        fs.rmSync(candidate, { force: true });
      }
    } catch {
      // Best-effort residue cleanup; ignore vanished or unreadable private files.
    }
  }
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

function tryReclaimDeadMutexHolder(
  mutexPath: string,
  lockPath: string,
  key: string,
): { reclaimed: boolean; blockerDetail?: string } {
  // Serialize concurrent reclaimers via an incarnation-bearing O_EXCL reclaim token so two
  // contenders can never race to rename a live replacement. Never perform an unserialized
  // rename on `reclaimLockPath` itself: if `reclaimLockPath` already exists (`EEXIST`),
  // report it as the active blocker so the caller fails closed after the bounded 5s timeout
  // naming both `mutexPath` and `reclaimLockPath` + holder for attended restart.
  const reclaimLockPath = `${mutexPath}.reclaim-lock`;
  const privateReclaimPath = `${reclaimLockPath}.attempt-${randomUUID()}`;
  let reclaimDev = 0n;
  let reclaimIno = 0n;
  let privateFd: number | undefined;
  let acquiredToken = false;
  try {
    retryPendingGateMutexRelease(reclaimLockPath);
    privateFd = fs.openSync(privateReclaimPath, "wx", 0o600);
    try {
      const st = fs.fstatSync(privateFd, { bigint: true });
      reclaimDev = st.dev;
      reclaimIno = st.ino;
      writeAllToFdSync(privateFd, Buffer.from(formatMutexHolderReceipt(), "utf8"));
    } finally {
      const fdToClose = privateFd;
      privateFd = undefined;
      if (fdToClose !== undefined) {
        fs.closeSync(fdToClose);
      }
    }
    try {
      fs.linkSync(privateReclaimPath, reclaimLockPath);
      acquiredToken = true;
    } catch (error) {
      if (hasErrnoCode(error, "EEXIST")) {
        const tokenHolder = readHolderDescriptionBestEffort(reclaimLockPath);
        return {
          reclaimed: false,
          blockerDetail: `reclaim-lock ${reclaimLockPath} (${formatHolderDiagnostic(tokenHolder)})`,
        };
      }
      return { reclaimed: false };
    }
  } finally {
    try {
      fs.rmSync(privateReclaimPath, { force: true });
    } catch (cleanupError) {
      console.warn(
        `[openclaw] Failed to remove private SQLite open-gate reclaim-token staging file ${privateReclaimPath}; orphan staging file remains for cleanup: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
    }
  }
  if (!acquiredToken) {
    return { reclaimed: false };
  }
  const ownedReclaimLock: OwnedMutexEntry = {
    mutexPath: reclaimLockPath,
    mutexDev: reclaimDev,
    mutexIno: reclaimIno,
  };
  const pendingMutex = getPendingGateMutexReleases();
  try {
    const preCheck = fs.lstatSync(mutexPath, { bigint: true, throwIfNoEntry: false });
    if (!preCheck) {
      return { reclaimed: true };
    }
    let raw: string;
    try {
      raw = fs.readFileSync(mutexPath, "utf8");
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        return { reclaimed: true };
      }
      return { reclaimed: false };
    }
    const parsed = parseMutexHolderReceipt(raw);
    if (!parsed || !isMutexHolderProvablyDead(parsed)) {
      return { reclaimed: false };
    }
    // Re-verify pathname still points to the exact dead-holder inode before renaming.
    const recheck = fs.lstatSync(mutexPath, { bigint: true, throwIfNoEntry: false });
    if (!recheck) {
      return { reclaimed: true };
    }
    if (recheck.dev !== preCheck.dev || recheck.ino !== preCheck.ino) {
      return { reclaimed: false };
    }
    const reclaimPath = `${mutexPath}.reclaim-${randomUUID()}`;
    try {
      fs.renameSync(mutexPath, reclaimPath);
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        return { reclaimed: true };
      }
      return { reclaimed: false };
    }
    const claimed = fs.lstatSync(reclaimPath, { bigint: true, throwIfNoEntry: false });
    if (!claimed) {
      sweepDeadHolderPrivateResidue(lockPath, raw);
      return { reclaimed: true };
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
      return { reclaimed: false };
    }
    fs.rmSync(reclaimPath, { force: true });
    sweepDeadHolderPrivateResidue(lockPath, raw);
    return { reclaimed: true };
  } finally {
    try {
      removeOwnedMutexFile(ownedReclaimLock);
      pendingMutex.delete(reclaimLockPath);
    } catch (rmError) {
      pendingMutex.set(reclaimLockPath, {
        key,
        retry: () => {
          removeOwnedMutexFile(ownedReclaimLock);
          pendingMutex.delete(reclaimLockPath);
        },
      });
      console.warn(
        `[openclaw] Failed to remove SQLite open-gate reclaim token ${reclaimLockPath}; cleanup retained as retryable obligation for ${key}: ${rmError instanceof Error ? rmError.message : String(rmError)}`,
      );
    }
  }
}

/**
 * Reclaim a canonical `<lockPath>` ONLY when we already hold `<lockPath>.mutex` AND the
 * existing canonical lockfile's incarnation receipt is a kernel-provably-dead thread of THIS process.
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
    sweepDeadHolderPrivateResidue(lockPath, raw);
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
  sweepDeadHolderPrivateResidue(lockPath, raw);
  return true;
}

function readHolderDescriptionBestEffort(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf8").trim() || "empty";
  } catch {
    return "unknown";
  }
}

/**
 * Called ONLY while the caller exclusively holds `mutexPath`. Clears any latent canonical
 * `<mutexPath>.reclaim-lock` left behind by a kernel-provably-dead same-process reclaimer
 * that died after removing the old mutex and before unlinking its reclaim token. Because
 * only the live holder of `mutexPath` runs this (and `tryReclaimDeadMutexHolder` never
 * unlinks an existing `.reclaim-lock`), this cleanup has a single exclusive owner.
 */
function cleanupDeadReclaimTokenUnderHeldMutex(mutexPath: string, lockPath: string): void {
  const reclaimLockPath = `${mutexPath}.reclaim-lock`;
  const preCheck = fs.lstatSync(reclaimLockPath, { bigint: true, throwIfNoEntry: false });
  if (!preCheck) {
    return;
  }
  let raw: string;
  try {
    raw = fs.readFileSync(reclaimLockPath, "utf8");
  } catch {
    return;
  }
  const parsed = parseMutexHolderReceipt(raw);
  if (!parsed || !isMutexHolderProvablyDead(parsed)) {
    return;
  }
  const deadClaim = `${reclaimLockPath}.dead-${randomUUID()}`;
  try {
    fs.renameSync(reclaimLockPath, deadClaim);
  } catch {
    return;
  }
  const claimed = fs.lstatSync(deadClaim, { bigint: true, throwIfNoEntry: false });
  if (!claimed) {
    sweepDeadHolderPrivateResidue(lockPath, raw);
    return;
  }
  if (claimed.dev !== preCheck.dev || claimed.ino !== preCheck.ino) {
    try {
      fs.linkSync(deadClaim, reclaimLockPath);
    } catch (error) {
      if (!hasErrnoCode(error, "EEXIST")) {
        throw error;
      }
      const existing = fs.lstatSync(reclaimLockPath, { bigint: true, throwIfNoEntry: false });
      if (!existing || existing.dev !== claimed.dev || existing.ino !== claimed.ino) {
        throw error;
      }
    }
    fs.rmSync(deadClaim, { force: true });
    return;
  }
  fs.rmSync(deadClaim, { force: true });
  sweepDeadHolderPrivateResidue(lockPath, raw);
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
    let lastReclaimBlocker: string | undefined;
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
            const blockerSuffix = lastReclaimBlocker ? `; blocked by ${lastReclaimBlocker}` : "";
            throw new Error(
              `Timed out waiting for SQLite open-gate mutex ${mutexPath} (${formatHolderDiagnostic(holderDesc)}${blockerSuffix}). Mutex was NOT removed because holder liveness could not be ruled out; retry after holder finishes or perform an attended restart.`,
              { cause: error },
            );
          }
          const reclaimOutcome = tryReclaimDeadMutexHolder(mutexPath, lockPath, key);
          if (reclaimOutcome.reclaimed) {
            lastReclaimBlocker = undefined;
            continue;
          }
          lastReclaimBlocker = reclaimOutcome.blockerDetail;
          if (Date.now() >= deadline) {
            const holderDesc = readHolderDescriptionBestEffort(mutexPath);
            const blockerSuffix = lastReclaimBlocker ? `; blocked by ${lastReclaimBlocker}` : "";
            throw new Error(
              `Timed out waiting for SQLite open-gate mutex ${mutexPath} (${formatHolderDiagnostic(holderDesc)}${blockerSuffix}). Mutex was NOT removed because holder liveness could not be ruled out; retry after holder finishes or perform an attended restart.`,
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
    cleanupDeadReclaimTokenUnderHeldMutex(mutexPath, lockPath);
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
                      `SQLite exclusive open gate ${entry.lockPath} is already held for inode ${key} in this process (${formatHolderDiagnostic(holderDesc)}). Gate was NOT removed because holder liveness could not be ruled out.`,
                      { cause: retryError },
                    );
                  }
                  throw retryError;
                }
              }
              const holderDesc = readHolderDescriptionBestEffort(entry.lockPath);
              throw new Error(
                `SQLite exclusive open gate ${entry.lockPath} is already held for inode ${key} in this process (${formatHolderDiagnostic(holderDesc)}). Gate was NOT removed because holder liveness could not be ruled out.`,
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
  const lockPath = resolveExclusiveOpenGateLockPath(stat.dev, stat.ino);
  const hasPendingRelease =
    getPendingGateReleases().has(key) || getPendingGateMutexReleases().has(`${lockPath}.mutex`);
  const pendingSuffix = hasPendingRelease
    ? `; retained pending gate release obligation is active for ${key} (retry required)`
    : "";
  if (holder) {
    const holderDesc = readHolderDescriptionBestEffort(lockPath);
    throw new Error(
      `SQLite database ${resolvedLocation} is fenced by an active exclusive commit gate ${lockPath} (dev=${stat.dev}, ino=${stat.ino}, ${formatHolderDiagnostic(holderDesc)}${pendingSuffix}). Gate was NOT removed because holder liveness could not be ruled out.`,
    );
  }
  if (fs.existsSync(lockPath)) {
    const reclaimed = withGatePathMutex(lockPath, key, () =>
      tryReclaimDeadCanonicalGateLocked(lockPath),
    );
    if (reclaimed) {
      return;
    }
    const holderDesc = readHolderDescriptionBestEffort(lockPath);
    throw new Error(
      `SQLite database ${resolvedLocation} is fenced by an active exclusive commit gate ${lockPath} (dev=${stat.dev}, ino=${stat.ino}, ${formatHolderDiagnostic(holderDesc)}${pendingSuffix}). Gate was NOT removed because holder liveness could not be ruled out.`,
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
