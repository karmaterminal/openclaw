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

function getExclusiveInodeOpenGates(): Map<string, symbol> {
  return resolveGlobalSingleton(EXCLUSIVE_INODE_OPEN_GATES_KEY, () => new Map<string, symbol>());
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
  lockDev?: bigint;
  lockIno?: bigint;
};

function removeOwnedGateLockfile(entry: OwnedGateLockEntry): void {
  // Never touch the canonical path when this attempt failed to establish (dev, ino)
  // ownership (a successor might already occupy it).
  if (entry.lockDev === undefined || entry.lockIno === undefined) {
    throw new Error(
      `Refusing to remove SQLite open-gate lockfile ${entry.lockPath}: lockfile identity was not established.`,
    );
  }
  // Atomically move `lockPath` to an attempt-unique `claimPath` BEFORE inspecting its
  // (dev, ino), eliminating the lstatSync -> rmSync pathname TOCTOU window:
  // - Any successor created at `lockPath` AFTER renameSync is untouched by rmSync(claimPath).
  // - Any successor that replaced `lockPath` BEFORE renameSync has a different (dev, ino)
  //   on `claimPath` and is restored to `lockPath`; `claimPath` is only unlinked if
  //   restoration succeeds (never discarding a foreign claim).
  const claimPath = `${entry.lockPath}.releasing-${randomUUID()}`;
  try {
    fs.renameSync(entry.lockPath, claimPath);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return;
    }
    throw error;
  }
  const claimed = fs.lstatSync(claimPath, { bigint: true, throwIfNoEntry: false });
  if (!claimed) {
    return;
  }
  if (claimed.dev !== entry.lockDev || claimed.ino !== entry.lockIno) {
    fs.linkSync(claimPath, entry.lockPath);
    fs.rmSync(claimPath, { force: true });
    return;
  }
  fs.rmSync(claimPath, { force: true });
}

export function acquireSqliteInodeExclusiveOpenGate(
  identities: ReadonlyArray<{ dev: bigint; ino: bigint }>,
): { token: symbol; release: () => void } {
  const exclusiveInodeOpenGates = getExclusiveInodeOpenGates();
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
  const acquired: OwnedGateLockEntry[] = [];
  try {
    for (const [key, entry] of ordered) {
      if (exclusiveInodeOpenGates.has(key)) {
        throw new Error(
          `SQLite exclusive open gate is already held for inode ${key} in this process.`,
        );
      }
      let lockFd: number;
      try {
        lockFd = fs.openSync(entry.lockPath, "wx", 0o600);
      } catch (error) {
        if (hasErrnoCode(error, "EEXIST")) {
          throw new Error(
            `SQLite exclusive open gate is already held for inode ${key} in this process.`,
            { cause: error },
          );
        }
        throw error;
      }
      // Cover EVERY post-create step (fstatSync, writeSync, Map.set, acquired.push, and
      // closeSync) inside one try/finally so no step can leak lockFd or an owned lockfile.
      const owned: OwnedGateLockEntry = { key, lockPath: entry.lockPath };
      let registeredInAcquired = false;
      try {
        const lockStat = fs.fstatSync(lockFd, { bigint: true });
        owned.lockDev = lockStat.dev;
        owned.lockIno = lockStat.ino;
        fs.writeSync(lockFd, `${process.pid}\n`);
        exclusiveInodeOpenGates.set(key, token);
        acquired.push(owned);
        registeredInAcquired = true;
      } catch (stepError) {
        if (!registeredInAcquired) {
          if (exclusiveInodeOpenGates.get(key) === token) {
            exclusiveInodeOpenGates.delete(key);
          }
          if (owned.lockDev !== undefined && owned.lockIno !== undefined) {
            try {
              removeOwnedGateLockfile(owned);
            } catch {
              // Preserve primary acquisition error during partial unwind.
            }
          }
        }
        throw stepError;
      } finally {
        fs.closeSync(lockFd);
      }
    }
  } catch (error) {
    for (const entry of acquired) {
      if (exclusiveInodeOpenGates.get(entry.key) === token) {
        exclusiveInodeOpenGates.delete(entry.key);
      }
      if (entry.lockDev !== undefined && entry.lockIno !== undefined) {
        try {
          removeOwnedGateLockfile(entry);
        } catch {
          // Preserve primary acquisition error during partial unwind.
        }
      }
    }
    throw error;
  }
  const remaining = new Set<OwnedGateLockEntry>(acquired);
  return {
    token,
    release() {
      let firstError: Error | undefined;
      for (const entry of Array.from(remaining)) {
        try {
          removeOwnedGateLockfile(entry);
          if (exclusiveInodeOpenGates.get(entry.key) === token) {
            exclusiveInodeOpenGates.delete(entry.key);
          }
          remaining.delete(entry);
        } catch (error) {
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
