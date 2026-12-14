// Opens SQLite files through the native-runtime and database-admission owners.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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

function getExclusiveInodeOpenGates(): Map<string, symbol> {
  return resolveGlobalSingleton(EXCLUSIVE_INODE_OPEN_GATES_KEY, () => new Map<string, symbol>());
}

function getPendingGateReleases(): Map<string, () => void> {
  return resolveGlobalSingleton(PENDING_GATE_RELEASES_KEY, () => new Map<string, () => void>());
}

/** Retry any previously failed gate releases in this process before starting recovery or a new commit. */
export function retryPendingSqliteInodeOpenGateReleases(): void {
  const pending = getPendingGateReleases();
  let firstError: Error | undefined;
  for (const retry of Array.from(pending.values())) {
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

function removeOwnedGateLockfile(entry: OwnedGateLockEntry): void {
  // If a prior attempt already claimed `entry.lockPath` to `entry.claimPath` and then
  // failed during `rmSync` or `linkSync` restoration, retry THAT EXACT `claimPath`
  // rather than generating a new claim name and abandoning the original claim file.
  if (!entry.claimPath) {
    // Compare identity BEFORE moving anything so a foreign/successor file already
    // occupying `entry.lockPath` is never displaced off its canonical name.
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
  }
  const claimPath = entry.claimPath;
  const claimed = fs.lstatSync(claimPath, { bigint: true, throwIfNoEntry: false });
  if (!claimed) {
    entry.claimPath = undefined;
    return;
  }
  if (claimed.dev !== entry.lockDev || claimed.ino !== entry.lockIno) {
    // Foreign claim raced into `lockPath` between preCheck and renameSync: restore it
    // to `entry.lockPath` BEFORE unlinking `claimPath` (never discarding a foreign claim).
    fs.linkSync(claimPath, entry.lockPath);
    fs.rmSync(claimPath, { force: true });
    entry.claimPath = undefined;
    return;
  }
  fs.rmSync(claimPath, { force: true });
  entry.claimPath = undefined;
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
  // Drain any retryable failed releases for the requested inodes before acquiring.
  for (const [key] of ordered) {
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
      let lockDev: bigint;
      let lockIno: bigint;
      let privateFd: number | undefined;
      try {
        privateFd = fs.openSync(privatePath, "wx", 0o600);
        try {
          const lockStat = fs.fstatSync(privateFd, { bigint: true });
          lockDev = lockStat.dev;
          lockIno = lockStat.ino;
          fs.writeSync(privateFd, `${process.pid}\n`);
        } finally {
          fs.closeSync(privateFd);
          privateFd = undefined;
        }
        // Atomically publish to the canonical lockPath via POSIX link(2) (fails with EEXIST
        // if another owner holds it, and `(lockDev, lockIno)` is already proven by construction!).
        try {
          fs.linkSync(privatePath, entry.lockPath);
        } catch (error) {
          if (hasErrnoCode(error, "EEXIST")) {
            throw new Error(
              `SQLite exclusive open gate is already held for inode ${key} in this process.`,
              { cause: error },
            );
          }
          throw error;
        }
      } finally {
        try {
          fs.rmSync(privatePath, { force: true });
        } catch {
          // Best-effort removal of attempt-private staging hardlink.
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
  if (holder || fs.existsSync(resolveExclusiveOpenGateLockPath(stat.dev, stat.ino))) {
    throw new Error(
      `SQLite database ${resolvedLocation} is fenced by an active exclusive commit gate (dev=${stat.dev}, ino=${stat.ino}).`,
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
