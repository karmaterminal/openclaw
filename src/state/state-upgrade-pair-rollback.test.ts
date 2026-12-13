import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import * as sqliteFileCopy from "../infra/sqlite-file-copy.js";
import type { DatabaseTarget } from "./state-upgrade-databases.js";
import {
  captureNonTrialPairRollback,
  completeNonTrialPairRollback,
  hasPendingNonTrialPairRollback,
  restoreNonTrialPairRollback,
} from "./state-upgrade-pair-rollback.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSqliteDb(pathname: string, label: string): void {
  fs.mkdirSync(path.dirname(pathname), { recursive: true });
  using db = new DatabaseSync(pathname);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE marker (label TEXT PRIMARY KEY) STRICT;
    INSERT INTO marker VALUES ('${label}');`);
}

function readMarker(pathname: string): string | undefined {
  using db = new DatabaseSync(pathname, { readOnly: true });
  return (db.prepare("SELECT label FROM marker").get() as { label: string } | undefined)?.label;
}

function pairTargets(stateDir: string, liveA: string, liveB: string): DatabaseTarget[] {
  return [
    { kind: "state", path: liveA, version: 39, minReader: 39, engine: "sqlite" },
    { kind: "agent", agentId: "main", path: liveB, version: 42, minReader: 42, engine: "sqlite" },
  ];
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("preserves live -wal and -shm sidecars when replacement staging fails before swap", async () => {
  const stateDir = makeTempDir("pair-rollback-stage-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  fs.writeFileSync(`${dbA}-wal`, "live-wal-bytes");
  fs.writeFileSync(`${dbA}-shm`, "live-shm-bytes");
  fs.writeFileSync(`${dbB}-wal`, "live-wal-b");

  const realCopy = sqliteFileCopy.copySqliteFile;
  let calls = 0;
  vi.spyOn(sqliteFileCopy, "copySqliteFile").mockImplementation(async (...args) => {
    calls += 1;
    if (calls === 2) {
      const err = new Error("ENOSPC: no space left on device") as NodeJS.ErrnoException;
      err.code = "ENOSPC";
      throw err;
    }
    return realCopy(...args);
  });

  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(/ENOSPC/);
  expect(fs.readFileSync(`${dbA}-wal`, "utf8")).toBe("live-wal-bytes");
  expect(fs.readFileSync(`${dbA}-shm`, "utf8")).toBe("live-shm-bytes");
  expect(fs.readFileSync(`${dbB}-wal`, "utf8")).toBe("live-wal-b");
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);

  vi.restoreAllMocks();
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).resolves.toBe(true);
  expect(readMarker(dbA)).toBe("before-a");
  expect(readMarker(dbB)).toBe("before-b");
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
});

it("refuses restore when a symlinked live alias was repointed to a different physical database", async () => {
  const stateDir = makeTempDir("pair-rollback-alias-");
  const externalDir = makeTempDir("pair-rollback-external-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const physicalOrig = path.join(externalDir, "orig.sqlite");
  const physicalOther = path.join(externalDir, "other.sqlite");
  const aliasB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(physicalOrig, "orig-b");
  makeSqliteDb(physicalOther, "other-b");
  fs.mkdirSync(path.dirname(aliasB), { recursive: true });
  fs.symlinkSync(physicalOrig, aliasB);

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, aliasB));
  expect(rollback).toBeDefined();

  fs.unlinkSync(aliasB);
  fs.symlinkSync(physicalOther, aliasB);

  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
    /resolves to .* instead of captured/i,
  );
  expect(readMarker(physicalOther)).toBe("other-b");
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
});

it("refuses a manifest whose backupDir is tampered to stateDir or an unrelated directory", async () => {
  const stateDir = makeTempDir("pair-rollback-dir-");
  const unrelated = path.join(stateDir, "unrelated-data");
  fs.mkdirSync(unrelated, { recursive: true });
  fs.writeFileSync(path.join(unrelated, "keep.txt"), "precious");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  const manifest = JSON.parse(fs.readFileSync(rollback!.manifestPath, "utf8")) as {
    backupDir: string;
  };
  manifest.backupDir = stateDir;
  fs.writeFileSync(rollback!.manifestPath, JSON.stringify(manifest));

  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
    /Invalid paired state upgrade rollback manifest/i,
  );
  expect(fs.readFileSync(path.join(unrelated, "keep.txt"), "utf8")).toBe("precious");
});

it("never leaves a published manifest without its backup images on directory fsync failure", async () => {
  const stateDir = makeTempDir("pair-rollback-fsync-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const realFsync = fs.fsyncSync;
  let manifestSeen = false;
  vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    if (!manifestSeen && hasPendingNonTrialPairRollback(stateDir)) {
      manifestSeen = true;
      const err = new Error("EIO: dir fsync failed") as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    }
    return realFsync(fd);
  });

  await expect(
    captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB)),
  ).rejects.toThrow(/EIO/);
  expect(manifestSeen).toBe(true);
  if (hasPendingNonTrialPairRollback(stateDir)) {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(stateDir, ".upgrade-pair-rollback.json"), "utf8"),
    ) as { entries: { backup: string }[] };
    for (const entry of manifest.entries) {
      expect(fs.existsSync(entry.backup)).toBe(true);
    }
  }
});

it("refuses to publish a fresh capture over an unsettled paired rollback manifest", async () => {
  const stateDir = makeTempDir("pair-rollback-unsettled-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const first = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(first).toBeDefined();

  await expect(
    captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB)),
  ).rejects.toThrow(/unsettled paired rollback manifest/i);
  completeNonTrialPairRollback(first);
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
});

it("fails closed on fresh start after dir-sync EIO following committed rename, keeps pair intact, and completes via explicit recovery", async () => {
  const stateDir = makeTempDir("pair-rollback-ambiguous-commit-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  {
    using a = new DatabaseSync(dbA);
    a.exec("UPDATE marker SET label = 'after-a'");
  }
  {
    using b = new DatabaseSync(dbB);
    b.exec("UPDATE marker SET label = 'after-b'");
  }

  // Inject EIO on backupDir fsync AFTER committed is renamed (and simulate process death / failed unlink
  // so committed remains on disk with durability unproven).
  const committedPath = path.join(rollback!.backupDir, "committed");
  const realFsync = fs.fsyncSync;
  let injected = false;
  vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    if (!injected && fs.existsSync(committedPath)) {
      injected = true;
      const err = new Error("EIO: commit dir-sync failed") as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    }
    return realFsync(fd);
  });

  expect(() => completeNonTrialPairRollback(rollback)).toThrow(/EIO/);
  expect(injected).toBe(true);
  vi.restoreAllMocks();

  // Fresh start MUST see the ambiguous commit state, FAIL CLOSED (refuse), and keep both manifests + images intact!
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
    /ambiguous/i,
  );
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  expect(fs.existsSync(path.join(rollback!.backupDir, "manifest.json"))).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }

  // Explicit recovery path completes the restore and settles cleanly.
  await expect(
    restoreNonTrialPairRollback(stateDir, { info: () => {} }, { allowAmbiguousCommit: true }),
  ).resolves.toBe(true);
  expect(readMarker(dbA)).toBe("before-a");
  expect(readMarker(dbB)).toBe("before-b");
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
});

it("unlinks manifest.json before removing committed so partial cleanup never re-exposes a committed run", async () => {
  const stateDir = makeTempDir("pair-rollback-cleanup-order-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  const rmOrder: string[] = [];
  const realRm = fs.rmSync;
  vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
    rmOrder.push(path.basename(String(target)));
    return realRm(target, opts);
  });

  completeNonTrialPairRollback(rollback, { warn: () => {} });
  vi.restoreAllMocks();

  const innerManifestIndex = rmOrder.indexOf("manifest.json");
  const committedIndex = rmOrder.indexOf("committed");
  expect(innerManifestIndex).toBeGreaterThanOrEqual(0);
  expect(committedIndex).toBeGreaterThan(innerManifestIndex);
});

it("treats EIO on backupDir fsync immediately after unlinking committing as genuine durable success", async () => {
  const stateDir = makeTempDir("pair-rollback-committing-unlink-eio-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  {
    using a = new DatabaseSync(dbA);
    a.exec("UPDATE marker SET label = 'after-a'");
  }
  {
    using b = new DatabaseSync(dbB);
    b.exec("UPDATE marker SET label = 'after-b'");
  }

  const committingPath = path.join(rollback!.backupDir, "committing");
  const committedPath = path.join(rollback!.backupDir, "committed");
  const warnings: string[] = [];
  const realFsync = fs.fsyncSync;
  let injected = false;
  vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    if (
      !injected &&
      fs.existsSync(committedPath) &&
      !fs.existsSync(committingPath) &&
      fs.existsSync(rollback!.manifestPath)
    ) {
      injected = true;
      const err = new Error(
        "EIO: post-unlink committing dir fsync failed",
      ) as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    }
    return realFsync(fd);
  });

  // Live owner warns & succeeds (committed was already file+dir synced before committing unlink).
  expect(() =>
    completeNonTrialPairRollback(rollback, { warn: (msg) => warnings.push(msg) }),
  ).not.toThrow();
  vi.restoreAllMocks();
  expect(injected).toBe(true);
  expect(warnings.some((msg) => /EIO/i.test(msg))).toBe(true);

  // Fresh process agrees: durably committed, never restores over migrated DBs.
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).resolves.toBe(false);
  expect(readMarker(dbA)).toBe("after-a");
  expect(readMarker(dbB)).toBe("after-b");
});

it("fails closed when a committed marker does not bind the captured pair", async () => {
  const stateDir = makeTempDir("pair-rollback-committed-mismatch-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  // Write a mismatched committed marker (wrong runId) with no committing file.
  fs.writeFileSync(
    path.join(rollback!.backupDir, "committed"),
    JSON.stringify({ v: 1, runId: "00000000-0000-0000-0000-000000000000", entries: [] }),
  );

  // Mismatched committed record must NOT authorize skipping recovery!
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
});

it("keeps a restart-visible recovery route on disk when killed after manifest unlink before dir-sync succeeds", async () => {
  const stateDir = makeTempDir("pair-rollback-inner-manifest-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  {
    using a = new DatabaseSync(dbA);
    a.exec("UPDATE marker SET label = 'after-a'");
  }
  {
    using b = new DatabaseSync(dbB);
    b.exec("UPDATE marker SET label = 'after-b'");
  }

  // Simulate SIGKILL immediately after unlinking top-level .upgrade-pair-rollback.json
  // (before dir-sync succeeds and before any republication could run).
  fs.rmSync(rollback!.manifestPath, { force: true });
  expect(fs.existsSync(rollback!.manifestPath)).toBe(false);

  // Fresh process (no in-memory fallbackRollback) must still discover and restore the pair!
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).resolves.toBe(true);
  expect(readMarker(dbA)).toBe("before-a");
  expect(readMarker(dbB)).toBe("before-b");
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
});

it("treats post-commit inner-manifest cleanup fsync EIO as a warning rather than triggering rollback", async () => {
  const stateDir = makeTempDir("pair-rollback-inner-fsync-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  const warnings: string[] = [];
  const realFsync = fs.fsyncSync;
  let injected = false;
  vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    if (!injected && !fs.existsSync(rollback!.manifestPath)) {
      injected = true;
      const err = new Error("EIO: post-commit stateDir fsync failed") as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    }
    return realFsync(fd);
  });

  expect(() =>
    completeNonTrialPairRollback(rollback, { warn: (msg) => warnings.push(msg) }),
  ).not.toThrow();
  expect(injected).toBe(true);
  expect(warnings.some((msg) => /EIO/i.test(msg))).toBe(true);
});

it("never restores over a committed upgrade when inner manifest unlink fails during completion", async () => {
  const stateDir = makeTempDir("pair-rollback-commit-unambiguous-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  {
    using a = new DatabaseSync(dbA);
    a.exec("UPDATE marker SET label = 'after-a'");
  }
  {
    using b = new DatabaseSync(dbB);
    b.exec("UPDATE marker SET label = 'after-b'");
  }

  const realRm = fs.rmSync;
  vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
    const s = String(target);
    if (s.endsWith("manifest.json") || s === rollback!.backupDir) {
      const err = new Error("EIO: inner manifest unlink failed") as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    }
    return realRm(target, opts);
  });

  const warnings: string[] = [];
  completeNonTrialPairRollback(rollback, { warn: (msg) => warnings.push(msg) });
  vi.restoreAllMocks();
  expect(warnings.some((msg) => /EIO/i.test(msg))).toBe(true);

  // Subsequent runtime accepts new writes after committed upgrade.
  {
    using a = new DatabaseSync(dbA);
    a.exec("UPDATE marker SET label = 'post-upgrade-write'");
  }

  // Next start MUST see the durable commit record and NEVER restore over post-upgrade writes!
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).resolves.toBe(false);
  expect(readMarker(dbA)).toBe("post-upgrade-write");
  expect(readMarker(dbB)).toBe("after-b");
});

it("never re-restores over new writes when inner manifest unlink fails during restore", async () => {
  const stateDir = makeTempDir("pair-rollback-restore-unambiguous-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  {
    using a = new DatabaseSync(dbA);
    a.exec("UPDATE marker SET label = 'half-migrated-a'");
  }

  const realRm = fs.rmSync;
  vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
    const s = String(target);
    if (s.endsWith("manifest.json") || s === rollback!.backupDir) {
      const err = new Error("EIO: restore cleanup failed") as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    }
    return realRm(target, opts);
  });

  await expect(
    restoreNonTrialPairRollback(stateDir, { info: () => {}, warn: () => {} }),
  ).resolves.toBe(true);
  vi.restoreAllMocks();
  expect(readMarker(dbA)).toBe("before-a");

  // Old runtime resumes and writes new data.
  {
    using a = new DatabaseSync(dbA);
    a.exec("UPDATE marker SET label = 'old-runtime-new-write'");
  }

  // Next start MUST NOT re-restore over the old runtime's new writes!
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).resolves.toBe(false);
  expect(readMarker(dbA)).toBe("old-runtime-new-write");
});

it("fails closed when scanning stateDir for inner rollback manifests hits an I/O error", () => {
  const stateDir = makeTempDir("pair-rollback-readdir-eio-");
  vi.spyOn(fs, "readdirSync").mockImplementation(() => {
    const err = new Error("EIO: cannot read stateDir") as NodeJS.ErrnoException;
    err.code = "EIO";
    throw err;
  });

  expect(() => hasPendingNonTrialPairRollback(stateDir)).toThrow(/EIO/);
});

it.each(["missing", "dangling"] as const)(
  "refuses restore when a live destination alias is %s",
  async (kind) => {
    const stateDir = makeTempDir(`pair-rollback-${kind}-`);
    const externalDir = makeTempDir(`pair-rollback-${kind}-ext-`);
    const dbA = path.join(stateDir, "state", "openclaw.sqlite");
    const physicalOrig = path.join(externalDir, "orig.sqlite");
    const aliasB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    makeSqliteDb(dbA, "before-a");
    makeSqliteDb(physicalOrig, "orig-b");
    fs.mkdirSync(path.dirname(aliasB), { recursive: true });
    fs.symlinkSync(physicalOrig, aliasB);

    const rollback = await captureNonTrialPairRollback(
      stateDir,
      pairTargets(stateDir, dbA, aliasB),
    );
    expect(rollback).toBeDefined();

    fs.unlinkSync(aliasB);
    if (kind === "dangling") {
      fs.symlinkSync(path.join(externalDir, "does-not-exist.sqlite"), aliasB);
    }

    await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
      /missing|dangling|verified destination/i,
    );
    expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
  },
);
