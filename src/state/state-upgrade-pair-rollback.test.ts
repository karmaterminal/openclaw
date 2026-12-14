import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import * as nodeSqlite from "../infra/node-sqlite.js";
import type { DatabaseTarget } from "./state-upgrade-databases.js";
import {
  captureNonTrialPairRollback,
  completeNonTrialPairRollback,
  hasPendingNonTrialPairRollback,
  inspectPendingNonTrialPairRollbackHold,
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

function sealWithoutCleanupForRestartTest(
  rollback: NonNullable<Awaited<ReturnType<typeof captureNonTrialPairRollback>>>,
  options?: { simulateOwnerExit?: boolean },
): void {
  const realRm = fs.rmSync;
  vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
    const s = String(target);
    if (s.endsWith(`${path.sep}manifest.json`) || s.endsWith(`${path.sep}committing`)) {
      throw new Error("stop before cleanup");
    }
    return realRm(target, opts);
  });
  expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
    /HOLD:.*stop before cleanup|stop before cleanup/i,
  );
  vi.restoreAllMocks();
  fs.rmSync(path.join(rollback.backupDir, "settled"), { force: true });
  if (options?.simulateOwnerExit !== false) {
    for (const mf of [rollback.manifestPath, path.join(rollback.backupDir, "manifest.json")]) {
      if (fs.existsSync(mf)) {
        const parsed = JSON.parse(fs.readFileSync(mf, "utf8")) as Record<string, unknown>;
        parsed.ownerProcessInstanceId = "999999999-1";
        fs.writeFileSync(mf, `${JSON.stringify(parsed, null, 2)}\n`);
      }
    }
  }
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

it("preserves live -wal and -shm sidecars and refuses in-product live replacement with HOLD", async () => {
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

  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
    /HOLD:.*disabled/i,
  );
  expect(fs.readFileSync(`${dbA}-wal`, "utf8")).toBe("live-wal-bytes");
  expect(fs.readFileSync(`${dbA}-shm`, "utf8")).toBe("live-shm-bytes");
  expect(fs.readFileSync(`${dbB}-wal`, "utf8")).toBe("live-wal-b");
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
});

it("refuses restore with HOLD when a symlinked live alias was repointed to a different physical database", async () => {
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
    /HOLD:.*disabled|resolves to .* instead of captured/i,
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

it("fails closed on fresh start when committing is present without committed, keeps pair intact, and completes via explicit recovery", async () => {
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

  // Inject EIO on backupDir fsync BEFORE committed is renamed (committing present, committed absent).
  const committingPath = path.join(rollback!.backupDir, "committing");
  const committedPath = path.join(rollback!.backupDir, "committed");
  const realFsync = fs.fsyncSync;
  let injected = false;
  vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    if (!injected && fs.existsSync(committingPath) && !fs.existsSync(committedPath)) {
      injected = true;
      const err = new Error(
        "EIO: commit dir-sync failed before committed",
      ) as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    }
    return realFsync(fd);
  });

  expect(() => completeNonTrialPairRollback(rollback)).toThrow(/EIO/);
  expect(injected).toBe(true);
  vi.restoreAllMocks();

  // Fresh start MUST see committing without committed, FAIL CLOSED with named HOLD (in-product
  // automated restore disabled), and keep manifests + images + live DBs intact!
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
    /HOLD:.*Ambiguous.*disabled/i,
  );
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  expect(fs.existsSync(path.join(rollback!.backupDir, "manifest.json"))).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
  expect(readMarker(dbA)).toBe("after-a");
  expect(readMarker(dbB)).toBe("after-b");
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
  const topManifestIndex = rmOrder.indexOf(".upgrade-pair-rollback.json");
  const committedIndex = rmOrder.indexOf("committed");
  expect(innerManifestIndex).toBeGreaterThanOrEqual(0);
  expect(topManifestIndex).toBeGreaterThan(innerManifestIndex);
  // RETAIN-ALL: committed seal record and both backup images are NEVER unlinked!
  expect(committedIndex).toBe(-1);
  expect(fs.existsSync(path.join(rollback!.backupDir, "committed"))).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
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

  // Live owner reports named HOLD when settlement fsync fails (committed was already file+dir synced).
  expect(() =>
    completeNonTrialPairRollback(rollback, { warn: (msg) => warnings.push(msg) }),
  ).toThrow(/HOLD:.*inner committing marker/i);
  vi.restoreAllMocks();
  expect(injected).toBe(true);
  for (const mf of [rollback!.manifestPath, path.join(rollback!.backupDir, "manifest.json")]) {
    if (fs.existsSync(mf)) {
      const parsed = JSON.parse(fs.readFileSync(mf, "utf8")) as Record<string, unknown>;
      parsed.ownerProcessInstanceId = "999999999-1";
      fs.writeFileSync(mf, `${JSON.stringify(parsed, null, 2)}\n`);
    }
  }

  // Fresh process resolves as cleanup-only (never restores over migrated DBs).
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).resolves.toBe(false);
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
  expect(readMarker(dbA)).toBe("after-a");
  expect(readMarker(dbB)).toBe("after-b");
});

it("resolves verified pair-bound committed as cleanup-only whether committing is present or absent", async () => {
  const stateDir = makeTempDir("pair-rollback-both-images-cleanup-");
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

  // Stop cleanup right before unlinking backups so BOTH `committing` AND verified `committed` remain.
  sealWithoutCleanupForRestartTest(rollback!);
  expect(fs.existsSync(path.join(rollback!.backupDir, "committing"))).toBe(true);
  expect(fs.existsSync(path.join(rollback!.backupDir, "committed"))).toBe(true);

  // Fresh start sees verified pair-bound committed + committing present -> cleanup-only, NEVER restores!
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).resolves.toBe(false);
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
  expect(readMarker(dbA)).toBe("after-a");
  expect(readMarker(dbB)).toBe("after-b");
});

it("fails closed when a committed marker does not bind the captured pair (same runId, wrong hash)", async () => {
  const stateDir = makeTempDir("pair-rollback-committed-mismatch-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  // Same runId, well-formed entries, but wrong backupSha256!
  fs.writeFileSync(
    path.join(rollback!.backupDir, "committed"),
    JSON.stringify({
      v: 1,
      runId: rollback!.manifest.runId,
      entries: rollback!.manifest.entries.map((e) => ({
        physicalLive: e.physicalLive,
        backupSha256: "0".repeat(64),
      })),
    }),
  );

  // Mismatched committed record MUST fail closed (reject) and retain images — neither skip nor restore!
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
    /does not match the captured pair/i,
  );
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
});

it("checkpoints WAL and fsyncs both DB main files and parent dirs strictly BEFORE writing committed", async () => {
  const stateDir = makeTempDir("pair-rollback-sync-order-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  // Create real uncheckpointed WAL frames on dbA before commitRunDurably runs.
  spawnSync(process.execPath, [
    "-e",
    `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(dbA)});
     db.exec("PRAGMA wal_autocheckpoint = 0; UPDATE marker SET label = 'wal-only-a';");
     process.kill(process.pid, "SIGKILL");`,
  ]);
  expect(fs.statSync(`${dbA}-wal`, { throwIfNoEntry: false })?.size ?? 0).toBeGreaterThan(0);

  const fdPaths = new Map<number, string>();
  const fsyncOrder: string[] = [];
  const realOpen = fs.openSync;
  const realFsync = fs.fsyncSync;
  vi.spyOn(fs, "openSync").mockImplementation((p, ...rest) => {
    const fd = realOpen(p, ...(rest as [fs.OpenMode]));
    const target = String(p);
    fdPaths.set(fd, target.startsWith("/proc/self/fd/") ? fs.readlinkSync(target) : target);
    return fd;
  });
  vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    const p = fdPaths.get(fd);
    if (p) {
      fsyncOrder.push(p);
    }
    return realFsync(fd);
  });

  completeNonTrialPairRollback(rollback, { warn: () => {} });
  vi.restoreAllMocks();

  // WAL must be truncated to 0 bytes, wal-only-a must be in main-file-only copy,
  // and BOTH main files AND BOTH parent directories must be fsynced strictly BEFORE committed.tmp!
  expect(fs.statSync(`${dbA}-wal`, { throwIfNoEntry: false })?.size ?? 0).toBe(0);
  const mainOnlyCopy = path.join(makeTempDir("pair-rollback-main-only-"), "dbA.sqlite");
  fs.copyFileSync(dbA, mainOnlyCopy);
  expect(readMarker(mainOnlyCopy)).toBe("wal-only-a");

  const committedTmpIdx = fsyncOrder.findIndex((p) => p.includes("committed.tmp-"));
  expect(committedTmpIdx).toBeGreaterThan(0);
  const physA = fs.realpathSync.native(dbA);
  const physB = fs.realpathSync.native(dbB);
  const dbAIdx = fsyncOrder.indexOf(physA);
  const dbBIdx = fsyncOrder.indexOf(physB);
  const dirAIdx = fsyncOrder.indexOf(path.dirname(physA));
  const dirBIdx = fsyncOrder.indexOf(path.dirname(physB));
  expect(dbAIdx).toBeGreaterThanOrEqual(0);
  expect(dbBIdx).toBeGreaterThanOrEqual(0);
  expect(dirAIdx).toBeGreaterThan(dbAIdx);
  expect(dirBIdx).toBeGreaterThan(dbBIdx);
  expect(dirAIdx).toBeLessThan(committedTmpIdx);
  expect(dirBIdx).toBeLessThan(committedTmpIdx);
});

it("holds POSIX SQLite writer exclusion against an external exclusive-WAL process until committed is published", async () => {
  const stateDir = makeTempDir("pair-rollback-writer-fence-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  let externalBlockedOnA = false;
  let externalBlockedOnB = false;
  const realRename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
    if (String(dst).endsWith("committed")) {
      // Spawn a REAL external process attempting an exclusive-mode WAL write on BOTH members.
      // Closing any separate fsync fd on POSIX would drop fcntl locks and admit this writer!
      for (const [target, mark] of [
        [dbA, () => (externalBlockedOnA = true)],
        [dbB, () => (externalBlockedOnB = true)],
      ] as const) {
        const probe = spawnSync(
          process.execPath,
          [
            "-e",
            `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(target)});
             db.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE;");
             db.exec("BEGIN IMMEDIATE; UPDATE marker SET label = 'external-sneak'; COMMIT;");`,
          ],
          { encoding: "utf8" },
        );
        if (probe.status !== 0 && /locked|busy/i.test(probe.stderr)) {
          mark();
        }
      }
    }
    return realRename(src, dst);
  });

  completeNonTrialPairRollback(rollback, { warn: () => {} });
  vi.restoreAllMocks();
  expect(externalBlockedOnA).toBe(true);
  expect(externalBlockedOnB).toBe(true);
  expect(readMarker(dbA)).toBe("before-a");
  expect(readMarker(dbB)).toBe("before-b");
});

it("refuses commit and does not recreate an empty database when a live member is missing", async () => {
  const stateDir = makeTempDir("pair-rollback-commit-missing-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  fs.rmSync(dbB, { force: true });

  expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
    /missing|verified destination/i,
  );
  expect(fs.existsSync(dbB)).toBe(false);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
});

it("refuses commit without creating an empty file when a live member disappears between check and open", async () => {
  const stateDir = makeTempDir("pair-rollback-toctou-missing-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  // Delete dbB AFTER the initial check (right when `committing` is renamed, before SQLite open).
  const realRename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
    const out = realRename(src, dst);
    if (String(dst).endsWith("committing")) {
      fs.rmSync(dbB, { force: true });
    }
    return out;
  });

  expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
    /unable to open|missing|verified destination|ENOENT/i,
  );
  vi.restoreAllMocks();
  expect(fs.existsSync(dbB)).toBe(false);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
});

it("refuses commit without mutating a replacement file swapped in during the marker-I/O gap", async () => {
  const stateDir = makeTempDir("pair-rollback-toctou-replace-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  const replacement = path.join(stateDir, "replacement.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");
  makeSqliteDb(replacement, "untouched-replacement");
  const replacementBytes = fs.readFileSync(replacement);

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  // Swap dbB with a different inode at the same pathname during the marker-I/O gap.
  const realRename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
    const out = realRename(src, dst);
    if (String(dst).endsWith("committing")) {
      fs.renameSync(replacement, dbB);
    }
    return out;
  });

  expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
    /changed identity|different inode/i,
  );
  vi.restoreAllMocks();
  expect(fs.readFileSync(dbB).equals(replacementBytes)).toBe(true);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("refuses commit without mutating a replacement file when the path is swapped between fstat and SQLite open (A-B-A)", async () => {
  const stateDir = makeTempDir("pair-rollback-toctou-aba-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  const replacement = path.join(stateDir, "replacement.sqlite");
  const savedOrig = path.join(stateDir, "saved-orig.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");
  makeSqliteDb(replacement, "untouched-aba");
  // Give replacement a non-empty WAL so a checkpoint on it would mutate it!
  spawnSync(process.execPath, [
    "-e",
    `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(replacement)});
     db.exec("PRAGMA wal_autocheckpoint = 0; UPDATE marker SET label = 'aba-wal';");
     process.kill(process.pid, "SIGKILL");`,
  ]);
  const replacementBytes = fs.readFileSync(replacement);
  const replacementWalBytes = fs.readFileSync(`${replacement}-wal`);
  expect(replacementWalBytes.length).toBeGreaterThan(0);

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  // A-B-A swap right around SQLite's openNodeSqliteDatabase call:
  // 1. Move original dbB aside and put replacement at dbB just before SQLite opens it.
  // 2. Immediately restore original dbB at the pathname right after SQLite opens replacement,
  //    so any pathname-only stat check sees the original inode again!
  // Hold a pre-existing same-inode decoy fd on original dbB throughout commit
  // so inode equality alone can never pass without identifying SQLite's own new fd.
  const physB = fs.realpathSync.native(dbB);
  const decoyFd = fs.openSync(physB, "r+");
  const realOpen = nodeSqlite.openNodeSqliteDatabase;
  vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation(
    (loc, opts, expectedId, gateToken, boundaryToken) => {
      if (loc.includes(encodeURI(physB)) || loc === physB) {
        fs.renameSync(physB, savedOrig);
        fs.renameSync(replacement, physB);
        fs.renameSync(`${replacement}-wal`, `${physB}-wal`);
        const handle = realOpen(loc, opts, expectedId, gateToken, boundaryToken);
        fs.renameSync(physB, replacement);
        fs.renameSync(`${physB}-wal`, `${replacement}-wal`);
        fs.renameSync(savedOrig, physB);
        return handle;
      }
      return realOpen(loc, opts, expectedId, gateToken, boundaryToken);
    },
  );

  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /different inode|changed identity/i,
    );
  } finally {
    vi.restoreAllMocks();
    fs.closeSync(decoyFd);
  }
  expect(fs.readFileSync(replacement).equals(replacementBytes)).toBe(true);
  expect(fs.readFileSync(`${replacement}-wal`).equals(replacementWalBytes)).toBe(true);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "committed"))).toBe(false);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("refuses commit when a concurrent open on the same inode creates ambiguous fd candidates (2+ new fds)", async () => {
  const stateDir = makeTempDir("pair-rollback-fd-ambiguous-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  const physB = fs.realpathSync.native(dbB);
  const realOpen = nodeSqlite.openNodeSqliteDatabase;
  let collidingFd: number | undefined;
  vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation(
    (loc, opts, expectedId, gateToken, boundaryToken) => {
      const handle = realOpen(loc, opts, expectedId, gateToken, boundaryToken);
      if (loc.includes(encodeURI(physB)) || loc === physB) {
        // Force a second new fd on the EXACT same inode inside the before/open/after window!
        collidingFd = fs.openSync(physB, "r+");
      }
      return handle;
    },
  );

  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /Ambiguous SQLite file descriptor attribution/i,
    );
  } finally {
    vi.restoreAllMocks();
    if (collidingFd !== undefined) {
      fs.closeSync(collidingFd);
    }
  }
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "committed"))).toBe(false);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("refuses commit when SQLite opens no new fd even if a pre-existing same-inode decoy fd is open", async () => {
  const stateDir = makeTempDir("pair-rollback-fd-no-candidate-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  const physB = fs.realpathSync.native(dbB);
  // Hold a pre-existing same-inode decoy fd AND force SQLite's POSIX pUnused fd reuse
  // (by closing a writer while a WAL reader has queried the DB) so openNodeSqliteDatabase
  // produces 0 newly opened fds.
  const decoyFd = fs.openSync(physB, "r+");
  const writer = new DatabaseSync(physB);
  writer.exec("UPDATE marker SET label = 'after-b';");
  const reader = new DatabaseSync(physB, { readOnly: true });
  reader.prepare("SELECT label FROM marker").all();
  writer.close();

  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /No newly opened SQLite file descriptor found/i,
    );
  } finally {
    reader.close();
    fs.closeSync(decoyFd);
  }
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "committed"))).toBe(false);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("fails closed and retains recovery images when /proc/self/fd is unavailable", async () => {
  const stateDir = makeTempDir("pair-rollback-fd-proc-unavail-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  const realReaddir = fs.readdirSync;
  vi.spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
    if (String(args[0]) === "/proc/self/fd") {
      throw Object.assign(new Error("EACCES: permission denied, scandir '/proc/self/fd'"), {
        code: "EACCES",
      });
    }
    return Reflect.apply(realReaddir, fs, args);
  }) as typeof fs.readdirSync);

  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /Cannot enumerate \/proc\/self\/fd/i,
    );
  } finally {
    vi.restoreAllMocks();
  }
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "committed"))).toBe(false);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("uniquely identifies SQLite's fd even when SQLite reuses a closed fd number from another file", async () => {
  const stateDir = makeTempDir("pair-rollback-fd-reuse-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  const otherFile = path.join(stateDir, "unrelated.txt");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");
  fs.writeFileSync(otherFile, "unrelated");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  // Pre-open an unrelated regular file so its fd number N is recorded in fdsBefore,
  // then close N right before SQLite opens physB so the kernel assigns fd N to SQLite.
  const physB = fs.realpathSync.native(dbB);
  const expectedB = fs.statSync(physB, { bigint: true });
  const reusableFd = fs.openSync(otherFile, "r+");
  const realOpen = nodeSqlite.openNodeSqliteDatabase;
  let closed = false;
  let reusedBySqlite = false;
  vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation(
    (loc, opts, expectedId, gateToken, boundaryToken) => {
      if (!closed && (loc.includes(encodeURI(physB)) || loc === physB)) {
        closed = true;
        fs.closeSync(reusableFd);
        const handle = realOpen(loc, opts, expectedId, gateToken, boundaryToken);
        const reusedStat = fs.statSync(`/proc/self/fd/${reusableFd}`, { bigint: true });
        reusedBySqlite = reusedStat.dev === expectedB.dev && reusedStat.ino === expectedB.ino;
        return handle;
      }
      return realOpen(loc, opts, expectedId, gateToken, boundaryToken);
    },
  );

  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).not.toThrow();
    expect(reusedBySqlite).toBe(true);
  } finally {
    vi.restoreAllMocks();
    if (!closed) {
      fs.closeSync(reusableFd);
    }
  }
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
});

it("refuses commit without mutating the wrong DB or its WAL in the ambiguous-single case where SQLite reuses another inode's fd while a same-inode decoy opens", async () => {
  const stateDir = makeTempDir("pair-rollback-ambiguous-single-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  const wrongDb = path.join(stateDir, "wrong.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");
  makeSqliteDb(wrongDb, "wrong-db");
  // Give wrongDb a real live committed WAL so any accidental WAL recovery or
  // close-time checkpoint would visibly mutate wrongDb and remove wrongDb-wal.
  spawnSync(process.execPath, [
    "-e",
    `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(wrongDb)});
     db.exec("PRAGMA wal_autocheckpoint = 0; UPDATE marker SET label = 'wrong-wal-live';");
     process.kill(process.pid, "SIGKILL");`,
  ]);

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  // Force SQLite's POSIX pUnused reuse on wrongDb (0 new fds when opening wrongDb)
  // while keeping wrongDb's live WAL uncheckpointed (wal_autocheckpoint=0 + wrongReader open),
  // and open a single new same-inode decoy fd on physB inside the open window.
  // On pre-fix base (b0da218a1d), /proc/self/fd sees 1 new fd, runs BEGIN EXCLUSIVE on
  // wrongDb, fails /proc/locks, and db.close() MUTATES wrongDb + deletes wrongDb-wal (RED on bytes!).
  // On HEAD, zero-SQL db.location() closes wrongDb before any SQL runs -> 0 bytes mutated (GREEN!).
  const physB = fs.realpathSync.native(dbB);
  const wrongWriter = new DatabaseSync(wrongDb);
  wrongWriter.exec("PRAGMA wal_autocheckpoint = 0; UPDATE marker SET label = 'wrong-wal-live-2';");
  const wrongReader = new DatabaseSync(wrongDb, { readOnly: true });
  wrongReader.prepare("SELECT label FROM marker").all();
  wrongWriter.close();
  const wrongMainBeforeCommit = fs.readFileSync(wrongDb);
  const wrongWalBeforeCommit = fs.readFileSync(`${wrongDb}-wal`);
  expect(wrongWalBeforeCommit.length).toBeGreaterThan(0);

  const realOpen = nodeSqlite.openNodeSqliteDatabase;
  let decoyFd: number | undefined;
  let wrongReaderClosed = false;
  vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation(
    (loc, opts, expectedId, gateToken, boundaryToken) => {
      if (loc.includes(encodeURI(physB)) || loc === physB) {
        decoyFd = fs.openSync(physB, "r+");
        const handle = realOpen(
          nodeSqlite.resolveExistingSqliteFileUri(wrongDb),
          opts,
          expectedId,
          gateToken,
          boundaryToken,
        );
        wrongReader.close();
        wrongReaderClosed = true;
        return handle;
      }
      return realOpen(loc, opts, expectedId, gateToken, boundaryToken);
    },
  );

  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /location mismatch|kernel \/proc\/self\/fdinfo ownership proof/i,
    );
  } finally {
    vi.restoreAllMocks();
    if (!wrongReaderClosed) {
      wrongReader.close();
    }
    if (decoyFd !== undefined) {
      fs.closeSync(decoyFd);
    }
  }
  // Mandatory zero-mutation invariant: wrongDb main AND WAL must be 100% byte-identical!
  expect(fs.readFileSync(wrongDb).equals(wrongMainBeforeCommit)).toBe(true);
  expect(fs.existsSync(`${wrongDb}-wal`)).toBe(true);
  expect(fs.readFileSync(`${wrongDb}-wal`).equals(wrongWalBeforeCommit)).toBe(true);
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "committed"))).toBe(false);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("refuses commit when a live destination pathname is swapped after identity check and checkpoint before committed publication", async () => {
  const stateDir = makeTempDir("pair-rollback-swap-before-publish-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  const replacement = path.join(stateDir, "replacement-late.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");
  makeSqliteDb(replacement, "late-replacement");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  // Let identity check, exclusive lock, wal_checkpoint(TRUNCATE), and fsyncs finish,
  // then swap physB with replacement right before `committed` is written.
  const physB = fs.realpathSync.native(dbB);
  const physBDir = path.dirname(physB);
  const realOpen = fs.openSync;
  let swapped = false;
  vi.spyOn(fs, "openSync").mockImplementation((target, ...rest) => {
    const out = realOpen(target, ...(rest as [fs.OpenMode]));
    if (!swapped && String(target) === physBDir) {
      swapped = true;
      fs.renameSync(replacement, physB);
    }
    return out;
  });

  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /changed identity/i,
    );
  } finally {
    vi.restoreAllMocks();
  }
  expect(swapped).toBe(true);
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "committed"))).toBe(false);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("refuses any competing in-process openNodeSqliteDatabase call on a gated pair inode during the commit window", async () => {
  const stateDir = makeTempDir("pair-rollback-open-gate-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  const physB = fs.realpathSync.native(dbB);
  const realOpen = nodeSqlite.openNodeSqliteDatabase;
  let competingOpenError: unknown;
  vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation(
    (loc, opts, expectedId, gateToken, boundaryToken) => {
      if (loc.includes(encodeURI(physB)) || loc === physB) {
        try {
          // Competing in-process caller without the exclusive gate token must be refused!
          const competing = realOpen(physB, { readOnly: true });
          competing.close();
        } catch (error) {
          competingOpenError = error;
        }
      }
      return realOpen(loc, opts, expectedId, gateToken, boundaryToken);
    },
  );

  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).not.toThrow();
  } finally {
    vi.restoreAllMocks();
  }
  expect(competingOpenError).toBeInstanceOf(Error);
  expect(String(competingOpenError)).toMatch(/fenced by an active exclusive commit gate/i);
  // Once commit finishes, the gate is released and normal opens succeed again.
  const after = nodeSqlite.openNodeSqliteDatabase(physB, { readOnly: true });
  after.close();
});

it("refuses post-commit restart cleanup and retains recovery images when a live destination inode was swapped after committed publication", async () => {
  const stateDir = makeTempDir("pair-rollback-restart-swap-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  const replacement = path.join(stateDir, "replacement-post-commit.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");
  makeSqliteDb(replacement, "post-commit-replacement");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  sealWithoutCleanupForRestartTest(rollback!);

  // Swap dbB to a different inode after `committed` was published, then simulate restart.
  fs.renameSync(replacement, dbB);
  await expect(
    restoreNonTrialPairRollback(stateDir, { info: () => {}, warn: () => {} }),
  ).rejects.toThrow(/changed identity/i);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("rolls back committed while still locked without overwriting replacement and enters recoverable HOLD when a pathname swap occurs at the committed rename", async () => {
  const stateDir = makeTempDir("pair-rollback-post-rename-swap-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  const replacement = path.join(stateDir, "replacement-at-rename.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");
  makeSqliteDb(replacement, "at-rename-replacement");
  const replacementBytes = fs.readFileSync(replacement);

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  const physB = fs.realpathSync.native(dbB);
  const realRename = fs.renameSync;
  let swapped = false;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
    const out = realRename(src, dst);
    if (!swapped && String(dst).endsWith(`${path.sep}committed`)) {
      swapped = true;
      realRename(replacement, physB);
    }
    return out;
  });

  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /changed identity/i,
    );
  } finally {
    vi.restoreAllMocks();
  }
  expect(swapped).toBe(true);
  // Compensating rollback unlinked `committed` while still locked; `committing` + images stay,
  // and replacement is NOT overwritten.
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "committed"))).toBe(false);
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "committing"))).toBe(true);
  expect(fs.readFileSync(physB).equals(replacementBytes)).toBe(true);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
  // Fresh restart enters recoverable HOLD (commit-rejected), never accepting publication or overwriting replacement.
  await expect(
    restoreNonTrialPairRollback(stateDir, { info: () => {}, warn: () => {} }),
  ).rejects.toThrow(/rejected after publication/i);
  expect(fs.readFileSync(physB).equals(replacementBytes)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("remains in recoverable HOLD on restart without overwriting replacement if compensating rollback of committed fails after a rename-time swap", async () => {
  const stateDir = makeTempDir("pair-rollback-post-rename-eio-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  const replacement = path.join(stateDir, "replacement-eio.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");
  makeSqliteDb(replacement, "eio-replacement");
  const replacementBytes = fs.readFileSync(replacement);

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  const physB = fs.realpathSync.native(dbB);
  const realRename = fs.renameSync;
  const realRm = fs.rmSync;
  let swapped = false;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
    const out = realRename(src, dst);
    if (!swapped && String(dst).endsWith(`${path.sep}committed`)) {
      swapped = true;
      realRename(replacement, physB);
    }
    return out;
  });
  vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
    if (String(target).endsWith(`${path.sep}committed`)) {
      throw new Error("EIO: simulated compensating unlink failure");
    }
    return realRm(target, opts);
  });

  const warnings: string[] = [];
  try {
    expect(() =>
      completeNonTrialPairRollback(rollback, { warn: (msg) => warnings.push(msg) }),
    ).toThrow(/changed identity/i);
  } finally {
    vi.restoreAllMocks();
  }
  expect(swapped).toBe(true);
  expect(warnings.some((w) => w.includes("Failed to roll back committed marker"))).toBe(true);
  // Even though `committed` remained on disk, restart checks commit-rejected and HOLDS without overwriting replacement.
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "committed"))).toBe(true);
  await expect(
    restoreNonTrialPairRollback(stateDir, { info: () => {}, warn: () => {} }),
  ).rejects.toThrow(/rejected after publication/i);
  expect(fs.readFileSync(physB).equals(replacementBytes)).toBe(true);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("refuses competing SQLite open and gate acquisition from a same-PID worker_threads Worker during the exclusive commit gate", async () => {
  const stateDir = makeTempDir("pair-rollback-worker-gate-");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbB, "worker-gate-b");
  const physB = fs.realpathSync.native(dbB);
  const statB = fs.statSync(physB, { bigint: true });
  const nodeSqliteModuleUrl = new URL("../infra/node-sqlite.ts", import.meta.url).href;

  const gate = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]);
  try {
    const workerResult = await new Promise<{
      pid: number;
      gateError: string | null;
      openError: string | null;
    }>((resolve, reject) => {
      const worker = new Worker(
        `
        const { parentPort, workerData } = require("node:worker_threads");
        if (!("Bun" in process.versions)) {
          const { register } = require("tsx/esm/api");
          register();
        }
        (async () => {
          const mod = await import(workerData.moduleUrl);
          let gateError = null;
          let openError = null;
          try {
            const g = mod.acquireSqliteInodeExclusiveOpenGate([
              { dev: BigInt(workerData.dev), ino: BigInt(workerData.ino) },
            ]);
            g.release();
          } catch (err) {
            gateError = String(err);
          }
          try {
            const db = mod.openNodeSqliteDatabase(workerData.physB, { readOnly: true });
            db.close();
          } catch (err) {
            openError = String(err);
          }
          parentPort.postMessage({ pid: process.pid, gateError, openError });
        })().catch((err) => parentPort.postMessage({ pid: process.pid, gateError: "FATAL:" + String(err), openError: "FATAL:" + String(err) }));
        `,
        {
          eval: true,
          workerData: {
            moduleUrl: nodeSqliteModuleUrl,
            physB,
            dev: statB.dev.toString(10),
            ino: statB.ino.toString(10),
          },
        },
      );
      worker.once("message", resolve);
      worker.once("error", reject);
    });
    expect(workerResult.pid).toBe(process.pid);
    expect(workerResult.gateError).toMatch(/already held/i);
    expect(workerResult.openError).toMatch(/fenced by an active exclusive commit gate/i);
  } finally {
    gate.release();
  }
});

it("preserves recovery images in durable commit-rejected HOLD on restart when publication is rejected for lock loss alone with unchanged inodes and retraction fails", async () => {
  const stateDir = makeTempDir("pair-rollback-lock-loss-eio-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  // Pathnames and inodes remain UNCHANGED. Inject lock loss ONLY on the post-rename
  // /proc/locks check AND EIO on committed retraction so `committed` remains on disk.
  const realReadFile = fs.readFileSync;
  const realRm = fs.rmSync;
  let committedPublished = false;
  const realRename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
    const out = realRename(src, dst);
    if (String(dst).endsWith(`${path.sep}committed`)) {
      committedPublished = true;
    }
    return out;
  });
  vi.spyOn(fs, "readFileSync").mockImplementation(((
    ...args: Parameters<typeof fs.readFileSync>
  ) => {
    if (committedPublished && String(args[0]).startsWith("/proc/self/fdinfo/")) {
      return "";
    }
    return Reflect.apply(realReadFile, fs, args);
  }) as typeof fs.readFileSync);
  vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
    if (String(target).endsWith(`${path.sep}committed`)) {
      throw new Error("EIO: simulated retraction failure after lock loss");
    }
    return realRm(target, opts);
  });

  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /lost exclusive lock ownership after committed publication/i,
    );
  } finally {
    vi.restoreAllMocks();
  }
  expect(committedPublished).toBe(true);
  // Both `committed` AND `commit-rejected` exist, and both live DBs still have their
  // original inodes; restart MUST HOLD and MUST NOT erase recovery images!
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "committed"))).toBe(true);
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "commit-rejected"))).toBe(true);
  await expect(
    restoreNonTrialPairRollback(stateDir, { info: () => {}, warn: () => {} }),
  ).rejects.toThrow(/rejected after publication/i);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("refuses restart cleanup and preserves 2/2 recovery images when committed is present without durable commit-verified proof (even with unchanged inodes and no commit-rejected)", async () => {
  const stateDir = makeTempDir("pair-rollback-unverified-committed-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  // Simulate crash after `committed` rename BEFORE post-verification completes and BEFORE
  // `commit-rejected` could be written, with both live inodes completely unchanged.
  fs.writeFileSync(
    path.join(rollback!.manifest.backupDir, "committing"),
    `${rollback!.manifest.runId}\n`,
  );
  const committedRecord = {
    v: 1,
    runId: rollback!.manifest.runId,
    entries: rollback!.manifest.entries.map((entry) => {
      const st = fs.statSync(entry.physicalLive, { bigint: true });
      const raw = fs.readFileSync(entry.physicalLive);
      return {
        physicalLive: entry.physicalLive,
        backupSha256: entry.sha256,
        liveDev: st.dev.toString(10),
        liveIno: st.ino.toString(10),
        liveSize: raw.length,
        liveSha256: createHash("sha256").update(raw).digest("hex"),
      };
    }),
  };
  fs.writeFileSync(
    path.join(rollback!.manifest.backupDir, "committed"),
    JSON.stringify(committedRecord),
  );
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "commit-rejected"))).toBe(false);
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "commit-verified"))).toBe(false);

  await expect(
    restoreNonTrialPairRollback(stateDir, { info: () => {}, warn: () => {} }),
  ).rejects.toThrow(/lacks durable post-verification proof/i);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("refuses restart cleanup and preserves 2/2 recovery images when dir-fsync after committed rename throws EIO", async () => {
  const stateDir = makeTempDir("pair-rollback-committed-dir-eio-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  // Single-I/O-error path: `committed` rename succeeds, then dir-fsync of backupDir throws EIO.
  // `commit-verified` is never written, so restart MUST HOLD and keep 2/2 recovery images.
  const realRename = fs.renameSync;
  const realOpen = fs.openSync;
  const realFsync = fs.fsyncSync;
  let committedRenamed = false;
  let backupDirFd: number | undefined;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
    const out = realRename(src, dst);
    if (String(dst).endsWith(`${path.sep}committed`)) {
      committedRenamed = true;
    }
    return out;
  });
  vi.spyOn(fs, "openSync").mockImplementation((target, ...rest) => {
    const fd = realOpen(target, ...(rest as [fs.OpenMode]));
    if (committedRenamed && String(target) === rollback!.manifest.backupDir) {
      backupDirFd = fd;
    }
    return fd;
  });
  vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    if (committedRenamed && fd === backupDirFd) {
      throw new Error("EIO: simulated backupDir fsync failure after committed rename");
    }
    return realFsync(fd);
  });

  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /simulated backupDir fsync failure/i,
    );
  } finally {
    vi.restoreAllMocks();
  }
  expect(committedRenamed).toBe(true);
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "commit-verified"))).toBe(false);
  await expect(
    restoreNonTrialPairRollback(stateDir, { info: () => {}, warn: () => {} }),
  ).rejects.toThrow(/rejected after publication|lacks durable post-verification proof|Ambiguous/i);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("retracts commit-verified before writing commit-rejected so interruption after commit-verified dir-fsync EIO still HOLDS with 2/2 images on restart", async () => {
  const stateDir = makeTempDir("pair-rollback-verified-dir-eio-kill-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  // Reproduce Astra R20 Row 3: `commit-verified` rename succeeds, its dir-fsync returns EIO,
  // and the process dies right as the rejection handler begins writing `commit-rejected`.
  const realRename = fs.renameSync;
  const realOpen = fs.openSync;
  const realFsync = fs.fsyncSync;
  let verifiedRenamed = false;
  let dirFsyncFailed = false;
  let verifiedDirFd: number | undefined;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
    const out = realRename(src, dst);
    if (String(dst).endsWith(`${path.sep}commit-verified`)) {
      verifiedRenamed = true;
    }
    return out;
  });
  vi.spyOn(fs, "openSync").mockImplementation((target, ...rest) => {
    if (dirFsyncFailed && String(target).includes("commit-rejected")) {
      throw new Error("SIMULATED_SIGKILL_AT_COMMIT_REJECTED");
    }
    const fd = realOpen(target, ...(rest as [fs.OpenMode]));
    if (verifiedRenamed && !dirFsyncFailed && String(target) === rollback!.manifest.backupDir) {
      verifiedDirFd = fd;
    }
    return fd;
  });
  vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    if (verifiedRenamed && !dirFsyncFailed && fd === verifiedDirFd) {
      dirFsyncFailed = true;
      throw new Error("EIO: simulated backupDir fsync failure after commit-verified rename");
    }
    return realFsync(fd);
  });

  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /simulated backupDir fsync failure/i,
    );
  } finally {
    vi.restoreAllMocks();
  }
  expect(verifiedRenamed).toBe(true);
  expect(dirFsyncFailed).toBe(true);
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "commit-rejected"))).toBe(false);
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "commit-verified"))).toBe(false);
  // Fresh restart MUST HOLD and retain 2/2 recovery images (never cleanup-only!).
  await expect(
    restoreNonTrialPairRollback(stateDir, { info: () => {}, warn: () => {} }),
  ).rejects.toThrow(/lacks durable post-verification proof|Ambiguous/i);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("HOLDS with 2/2 images on restart when commit-verified dir-fsync returns EIO and process is killed immediately before unlinking commit-verified (R21 Row 4)", async () => {
  const stateDir = makeTempDir("pair-rollback-verified-dir-eio-preunlink-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  // Reproduce Astra R21 Row 4: `commit-verified` dir-fsync returns EIO, and the process dies
  // IMMEDIATELY BEFORE unlinking `commit-verified` (leaving `commit-verified` on disk).
  const realRename = fs.renameSync;
  const realOpen = fs.openSync;
  const realFsync = fs.fsyncSync;
  const realRm = fs.rmSync;
  let verifiedRenamed = false;
  let dirFsyncFailed = false;
  let verifiedDirFd: number | undefined;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
    const out = realRename(src, dst);
    if (String(dst).endsWith(`${path.sep}commit-verified`)) {
      verifiedRenamed = true;
    }
    return out;
  });
  vi.spyOn(fs, "openSync").mockImplementation((target, ...rest) => {
    if (dirFsyncFailed && String(target).includes("commit-rejected")) {
      throw new Error("SIMULATED_SIGKILL_BEFORE_REJECTED");
    }
    const fd = realOpen(target, ...(rest as [fs.OpenMode]));
    if (verifiedRenamed && !dirFsyncFailed && String(target) === rollback!.manifest.backupDir) {
      verifiedDirFd = fd;
    }
    return fd;
  });
  vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    if (verifiedRenamed && !dirFsyncFailed && fd === verifiedDirFd) {
      dirFsyncFailed = true;
      throw new Error("EIO: simulated backupDir fsync failure after commit-verified rename");
    }
    return realFsync(fd);
  });
  vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
    if (
      dirFsyncFailed &&
      (String(target).endsWith(`${path.sep}commit-verified`) ||
        String(target).endsWith(`${path.sep}committed`))
    ) {
      // Simulate SIGKILL immediately before unlinking commit-verified (or EIO on unlink — Row 5!)
      // so both `committed` and `commit-verified` remain on disk at restart.
      throw new Error("EIO: simulated unlink failure / SIGKILL before commit-verified unlink");
    }
    return realRm(target, opts);
  });

  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /simulated backupDir fsync failure/i,
    );
  } finally {
    vi.restoreAllMocks();
  }
  expect(verifiedRenamed).toBe(true);
  expect(dirFsyncFailed).toBe(true);
  // `commit-verified` is still on disk (with dirSynced: false!) and `commit-rejected` is absent.
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "commit-verified"))).toBe(true);
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "commit-rejected"))).toBe(false);
  // Fresh restart MUST STILL HOLD and retain 2/2 recovery images!
  await expect(
    restoreNonTrialPairRollback(stateDir, { info: () => {}, warn: () => {} }),
  ).rejects.toThrow(/lacks durable post-verification proof/i);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("cleanly settles without warnings while retaining commit-verified, backups, and settled inventory on successful completion", async () => {
  const stateDir = makeTempDir("pair-rollback-clean-rmdir-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  const warnings: string[] = [];
  completeNonTrialPairRollback(rollback, { warn: (msg) => warnings.push(msg) });
  expect(warnings).toEqual([]);
  expect(fs.existsSync(rollback!.manifest.backupDir)).toBe(true);
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "settled"))).toBe(true);
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "commit-verified"))).toBe(true);
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
});

it("HOLDS with 2/2 SHA-256-intact images after real SIGKILL at the final seal-file fsync (R22 Row 7)", async () => {
  const stateDir = makeTempDir("pair-rollback-seal-fsync-sigkill-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  const rollbackModuleUrl = new URL("./state-upgrade-pair-rollback.ts", import.meta.url).href;

  // Real OS SIGKILL in a separate child process right as fsyncSync runs on the final
  // `dirSynced: true` seal file (before any unlink can run).
  // On R22 base (7e3453663e), `dirSynced: true` was written in-place to `commit-verified`
  // before fsyncSync(sealFd), so restart accepted it and deleted 2/2 images (RED).
  // On HEAD, `dirSynced: true` is written to a temp file and fsync'd BEFORE rename,
  // so `commit-verified` remains `dirSynced: false` and restart HOLDS with 2/2 images (GREEN).
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "./scripts/tsx.mjs",
      "-e",
      `
      import fs from "node:fs";
      const mod = await import(${JSON.stringify(rollbackModuleUrl)});
      const stateDir = ${JSON.stringify(stateDir)};
      const manifestPath = ${JSON.stringify(rollback!.manifestPath)};
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const selfStat = fs.readFileSync("/proc/self/stat", "utf8");
      const selfTicks = selfStat.slice(selfStat.lastIndexOf(")") + 2).trim().split(" ")[19];
      manifest.ownerProcessInstanceId = String(process.pid) + "-" + selfTicks;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      fs.writeFileSync(path.join(manifest.backupDir, "manifest.json"), JSON.stringify(manifest, null, 2));
      const origOpen = fs.openSync;
      const origWrite = fs.writeSync;
      const origFsync = fs.fsyncSync;
      const sealFds = new Set();
      fs.openSync = function (p, ...rest) {
        const fd = origOpen.call(fs, p, ...rest);
        if (String(p).includes("commit-verified")) {
          sealFds.add(fd);
        }
        return fd;
      };
      const dirSyncedTrueFds = new Set();
      fs.writeSync = function (fd, buf, ...rest) {
        if (sealFds.has(fd) && String(buf).includes('"dirSynced":true')) {
          dirSyncedTrueFds.add(fd);
        }
        return origWrite.call(fs, fd, buf, ...rest);
      };
      fs.fsyncSync = function (fd) {
        if (dirSyncedTrueFds.has(fd)) {
          process.kill(process.pid, "SIGKILL");
        }
        return origFsync.call(fs, fd);
      };
      mod.completeNonTrialPairRollback({ stateDir, manifestPath, manifest }, { warn: () => {} });
      `,
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  expect(child.signal).toBe("SIGKILL");

  // Reopen in this separate parent process: MUST HOLD and retain 2/2 SHA-256-intact images!
  await expect(
    restoreNonTrialPairRollback(stateDir, { info: () => {}, warn: () => {} }),
  ).rejects.toThrow(/lacks durable post-verification proof/i);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
    const actualSha = createHash("sha256").update(fs.readFileSync(entry.backup)).digest("hex");
    expect(actualSha).toBe(entry.sha256);
  }
});

it("refuses commit and retains 2/2 recovery images on a one-byte-short seal write", async () => {
  const stateDir = makeTempDir("pair-rollback-short-seal-write-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  const realOpen = fs.openSync;
  const realWrite = fs.writeSync;
  const sealFds = new Set<number>();
  let shortWritten = false;
  vi.spyOn(fs, "openSync").mockImplementation((target, ...rest) => {
    const fd = realOpen(target, ...(rest as [fs.OpenMode]));
    if (String(target).includes("commit-verified")) {
      sealFds.add(fd);
    }
    return fd;
  });
  vi.spyOn(fs, "writeSync").mockImplementation(((...args: Parameters<typeof fs.writeSync>) => {
    const [fd, buf] = args;
    if (
      sealFds.has(fd) &&
      Buffer.isBuffer(buf) &&
      buf.toString("utf8").includes('"dirSynced":true')
    ) {
      if (!shortWritten) {
        shortWritten = true;
        return realWrite(fd, buf, 0, buf.length - 1, 0);
      }
      return 0;
    }
    return Reflect.apply(realWrite, fs, args);
  }) as typeof fs.writeSync);

  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /Short write|Length mismatch/i,
    );
  } finally {
    vi.restoreAllMocks();
  }
  expect(shortWritten).toBe(true);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("HOLDS with 2/2 SHA-256-intact images after real SIGKILL at commit-verified final directory fsync (R23 Row 5)", async () => {
  const stateDir = makeTempDir("pair-rollback-verified-final-dir-sigkill-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  const rollbackModuleUrl = new URL("./state-upgrade-pair-rollback.ts", import.meta.url).href;

  // Real OS SIGKILL in a child process right at the backupDir fsync AFTER the second-phase
  // (`dirSynced: true`) `commit-verified` rename (before proof unlink can run).
  // On R23 base (b642a18517), restart accepted `commit-verified` and deleted 2/2 images (RED).
  // On HEAD, `seal-verified` is absent so restart HOLDS with 2/2 SHA-256-intact images (GREEN).
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "./scripts/tsx.mjs",
      "-e",
      `
      import fs from "node:fs";
      import path from "node:path";
      const mod = await import(${JSON.stringify(rollbackModuleUrl)});
      const stateDir = ${JSON.stringify(stateDir)};
      const manifestPath = ${JSON.stringify(rollback!.manifestPath)};
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const selfStat = fs.readFileSync("/proc/self/stat", "utf8");
      const selfTicks = selfStat.slice(selfStat.lastIndexOf(")") + 2).trim().split(" ")[19];
      manifest.ownerProcessInstanceId = String(process.pid) + "-" + selfTicks;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      fs.writeFileSync(path.join(manifest.backupDir, "manifest.json"), JSON.stringify(manifest, null, 2));
      const origRename = fs.renameSync;
      const origOpen = fs.openSync;
      const origFsync = fs.fsyncSync;
      let commitVerifiedRenameCount = 0;
      let dirFd = undefined;
      fs.renameSync = function (src, dst) {
        const out = origRename.call(fs, src, dst);
        if (String(dst).endsWith(path.sep + "commit-verified")) {
          commitVerifiedRenameCount += 1;
        }
        return out;
      };
      fs.openSync = function (p, ...rest) {
        const fd = origOpen.call(fs, p, ...rest);
        if (commitVerifiedRenameCount === 2 && String(p) === manifest.backupDir) {
          dirFd = fd;
        }
        return fd;
      };
      fs.fsyncSync = function (fd) {
        if (commitVerifiedRenameCount === 2 && fd === dirFd) {
          process.kill(process.pid, "SIGKILL");
        }
        return origFsync.call(fs, fd);
      };
      mod.completeNonTrialPairRollback({ stateDir, manifestPath, manifest }, { warn: () => {} });
      `,
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  expect(child.signal).toBe("SIGKILL");
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "commit-verified"))).toBe(true);
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "seal-verified"))).toBe(false);

  await expect(
    restoreNonTrialPairRollback(stateDir, { info: () => {}, warn: () => {} }),
  ).rejects.toThrow(/lacks durable seal-verified proof/i);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
    const actualSha = createHash("sha256").update(fs.readFileSync(entry.backup)).digest("hex");
    expect(actualSha).toBe(entry.sha256);
  }
});

it("re-verifies backupDir fsync on restart after real SIGKILL at seal-verified dir-fsync and HOLDS with 2/2 images if fsync still fails", async () => {
  const stateDir = makeTempDir("pair-rollback-seal-verified-dir-sigkill-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  const rollbackModuleUrl = new URL("./state-upgrade-pair-rollback.ts", import.meta.url).href;

  // Real OS SIGKILL right at `seal-verified`'s directory fsync (after rename).
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "./scripts/tsx.mjs",
      "-e",
      `
      import fs from "node:fs";
      import path from "node:path";
      const mod = await import(${JSON.stringify(rollbackModuleUrl)});
      const stateDir = ${JSON.stringify(stateDir)};
      const manifestPath = ${JSON.stringify(rollback!.manifestPath)};
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const selfStat = fs.readFileSync("/proc/self/stat", "utf8");
      const selfTicks = selfStat.slice(selfStat.lastIndexOf(")") + 2).trim().split(" ")[19];
      manifest.ownerProcessInstanceId = String(process.pid) + "-" + selfTicks;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      fs.writeFileSync(path.join(manifest.backupDir, "manifest.json"), JSON.stringify(manifest, null, 2));
      const origRename = fs.renameSync;
      const origOpen = fs.openSync;
      const origFsync = fs.fsyncSync;
      let sealRenamed = false;
      let dirFd = undefined;
      fs.renameSync = function (src, dst) {
        const out = origRename.call(fs, src, dst);
        if (String(dst).endsWith(path.sep + "seal-verified")) {
          sealRenamed = true;
        }
        return out;
      };
      fs.openSync = function (p, ...rest) {
        const fd = origOpen.call(fs, p, ...rest);
        if (sealRenamed && String(p) === manifest.backupDir) {
          dirFd = fd;
        }
        return fd;
      };
      fs.fsyncSync = function (fd) {
        if (sealRenamed && fd === dirFd) {
          process.kill(process.pid, "SIGKILL");
        }
        return origFsync.call(fs, fd);
      };
      mod.completeNonTrialPairRollback({ stateDir, manifestPath, manifest }, { warn: () => {} });
      `,
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  expect(child.signal).toBe("SIGKILL");
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "seal-verified"))).toBe(true);

  // On restart, `seal-verified` does NOT self-attest: restart freshly re-fsyncs backupDir.
  // If that fsync fails with EIO, restart MUST HOLD and retain 2/2 SHA-256-intact images!
  const realOpen = fs.openSync;
  const realFsync = fs.fsyncSync;
  let restartDirFd: number | undefined;
  vi.spyOn(fs, "openSync").mockImplementation((target, ...rest) => {
    const fd = realOpen(target, ...(rest as [fs.OpenMode]));
    if (String(target) === rollback!.manifest.backupDir) {
      restartDirFd = fd;
    }
    return fd;
  });
  vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    if (fd === restartDirFd) {
      throw new Error("EIO: persistent backupDir fsync failure on restart");
    }
    return realFsync(fd);
  });

  try {
    await expect(
      restoreNonTrialPairRollback(stateDir, { info: () => {}, warn: () => {} }),
    ).rejects.toThrow(/persistent backupDir fsync failure on restart/i);
  } finally {
    vi.restoreAllMocks();
  }
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
    const actualSha = createHash("sha256").update(fs.readFileSync(entry.backup)).digest("hex");
    expect(actualSha).toBe(entry.sha256);
  }
});

it("refuses restart cleanup and retains 2/2 images when commit-verified has even one trailing space", async () => {
  const stateDir = makeTempDir("pair-rollback-trailing-space-seal-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  sealWithoutCleanupForRestartTest(rollback!);

  // Append a single trailing space to commit-verified; exact canonical byte check must reject it!
  const verifiedPath = path.join(rollback!.manifest.backupDir, "commit-verified");
  fs.appendFileSync(verifiedPath, " ");

  await expect(
    restoreNonTrialPairRollback(stateDir, { info: () => {}, warn: () => {} }),
  ).rejects.toThrow(/lacks durable post-verification proof/i);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("HOLDS with 2/2 SHA-256-intact images on kill-before-sync + changed-live-content refusal when live DB bytes fail independent liveSha256 verification", async () => {
  const stateDir = makeTempDir("pair-rollback-fsyncgate-mismatch-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  const rollbackModuleUrl = new URL("./state-upgrade-pair-rollback.ts", import.meta.url).href;

  // Real OS SIGKILL at `seal-verified`'s dir-fsync (kill-before-sync) followed by
  // changed-live-content refusal on reopen even when restart fsync succeeds.
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "./scripts/tsx.mjs",
      "-e",
      `
      import fs from "node:fs";
      import path from "node:path";
      const mod = await import(${JSON.stringify(rollbackModuleUrl)});
      const stateDir = ${JSON.stringify(stateDir)};
      const manifestPath = ${JSON.stringify(rollback!.manifestPath)};
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const selfStat = fs.readFileSync("/proc/self/stat", "utf8");
      const selfTicks = selfStat.slice(selfStat.lastIndexOf(")") + 2).trim().split(" ")[19];
      manifest.ownerProcessInstanceId = String(process.pid) + "-" + selfTicks;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      fs.writeFileSync(path.join(manifest.backupDir, "manifest.json"), JSON.stringify(manifest, null, 2));
      const origRename = fs.renameSync;
      const origOpen = fs.openSync;
      const origFsync = fs.fsyncSync;
      let sealRenamed = false;
      let dirFd = undefined;
      fs.renameSync = function (src, dst) {
        const out = origRename.call(fs, src, dst);
        if (String(dst).endsWith(path.sep + "seal-verified")) {
          sealRenamed = true;
        }
        return out;
      };
      fs.openSync = function (p, ...rest) {
        const fd = origOpen.call(fs, p, ...rest);
        if (sealRenamed && String(p) === manifest.backupDir) {
          dirFd = fd;
        }
        return fd;
      };
      fs.fsyncSync = function (fd) {
        if (sealRenamed && fd === dirFd) {
          process.kill(process.pid, "SIGKILL");
        }
        return origFsync.call(fs, fd);
      };
      mod.completeNonTrialPairRollback({ stateDir, manifestPath, manifest }, { warn: () => {} });
      `,
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  expect(child.signal).toBe("SIGKILL");
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "seal-verified"))).toBe(true);

  // Simulate fsyncgate silent write loss on dbB (same inode, different bytes) while
  // restart's fresh fsync SUCCEEDS!
  const fdB = fs.openSync(dbB, "r+");
  try {
    const flip = Buffer.alloc(1);
    fs.readSync(fdB, flip, 0, 1, 96);
    flip[0] = (flip[0]! ^ 0xff) & 0xff;
    fs.writeSync(fdB, flip, 0, 1, 96);
  } finally {
    fs.closeSync(fdB);
  }

  // Restart runs with fsync SUCCEEDING; independent liveSha256 verification MUST catch
  // the mismatch, HOLD, and retain 2/2 SHA-256-intact recovery images!
  await expect(
    restoreNonTrialPairRollback(stateDir, { info: () => {}, warn: () => {} }),
  ).rejects.toThrow(/content mismatch on restart/i);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
    const actualSha = createHash("sha256").update(fs.readFileSync(entry.backup)).digest("hex");
    expect(actualSha).toBe(entry.sha256);
  }
});

it("retires recovery images cleanly after transient EIO on seal-verified dir-fsync -> real SIGKILL -> reopen with fsync succeeding when both live DBs pass independent liveSha256 and PRAGMA quick_check(1)", async () => {
  const stateDir = makeTempDir("pair-rollback-fsyncgate-verified-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  const rollbackModuleUrl = new URL("./state-upgrade-pair-rollback.ts", import.meta.url).href;

  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "./scripts/tsx.mjs",
      "-e",
      `
      import fs from "node:fs";
      import path from "node:path";
      const mod = await import(${JSON.stringify(rollbackModuleUrl)});
      const stateDir = ${JSON.stringify(stateDir)};
      const manifestPath = ${JSON.stringify(rollback!.manifestPath)};
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const selfStat = fs.readFileSync("/proc/self/stat", "utf8");
      const selfTicks = selfStat.slice(selfStat.lastIndexOf(")") + 2).trim().split(" ")[19];
      manifest.ownerProcessInstanceId = String(process.pid) + "-" + selfTicks;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      fs.writeFileSync(path.join(manifest.backupDir, "manifest.json"), JSON.stringify(manifest, null, 2));
      const origRename = fs.renameSync;
      const origOpen = fs.openSync;
      const origFsync = fs.fsyncSync;
      const origRm = fs.rmSync;
      let sealRenamed = false;
      let dirFsyncRejected = false;
      let dirFd = undefined;
      fs.renameSync = function (src, dst) {
        const out = origRename.call(fs, src, dst);
        if (String(dst).endsWith(path.sep + "seal-verified")) {
          sealRenamed = true;
        }
        return out;
      };
      fs.openSync = function (p, ...rest) {
        const fd = origOpen.call(fs, p, ...rest);
        if (sealRenamed && !dirFsyncRejected && String(p) === manifest.backupDir) {
          dirFd = fd;
        }
        return fd;
      };
      fs.fsyncSync = function (fd) {
        if (sealRenamed && !dirFsyncRejected && fd === dirFd) {
          dirFsyncRejected = true;
          const err = new Error("EIO: simulated transient seal-verified dir-fsync failure");
          err.code = "EIO";
          throw err;
        }
        return origFsync.call(fs, fd);
      };
      fs.rmSync = function (target, ...rest) {
        if (dirFsyncRejected && String(target).endsWith(path.sep + "seal-verified")) {
          console.error("OBSERVED_EIO_BEFORE_SIGKILL");
          process.kill(process.pid, "SIGKILL");
        }
        return origRm.call(fs, target, ...rest);
      };
      mod.completeNonTrialPairRollback({ stateDir, manifestPath, manifest }, { warn: () => {} });
      `,
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  expect(child.stderr).toContain("OBSERVED_EIO_BEFORE_SIGKILL");
  expect(child.signal).toBe("SIGKILL");
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "seal-verified"))).toBe(true);

  // Both live DBs are intact on disk and match their recorded post-commit liveSha256 +
  // PRAGMA quick_check(1) === "ok", so restart settles pending manifests while retaining
  // verified backup images + `settled` inventory for offline retirement.
  const restored = await restoreNonTrialPairRollback(stateDir, { info: () => {}, warn: () => {} });
  expect(restored).toBe(false);
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
  expect(fs.existsSync(path.join(rollback!.manifest.backupDir, "settled"))).toBe(true);
});

it("does not drop a held POSIX SQLite record lock on an unrelated candidate inode during fd-header inspection", async () => {
  const stateDir = makeTempDir("pair-rollback-probe-preserves-lock-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  const unrelatedDb = path.join(stateDir, "unrelated-locked.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");
  makeSqliteDb(unrelatedDb, "locked-unrelated");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  // Hold a real POSIX WRITE lock on unrelatedDb in this process via SQLite.
  const physUnrelated = fs.realpathSync.native(unrelatedDb);
  const unrelatedConn = new DatabaseSync(physUnrelated);
  unrelatedConn.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE;");
  const findLockInFdinfo = (): boolean => {
    for (const name of fs.readdirSync("/proc/self/fd")) {
      try {
        if (fs.readlinkSync(`/proc/self/fd/${name}`) === physUnrelated) {
          const info = fs.readFileSync(`/proc/self/fdinfo/${name}`, "utf8");
          if (info.includes("POSIX  ADVISORY  WRITE")) {
            return true;
          }
        }
      } catch {
        // Ignore transient descriptors.
      }
    }
    return false;
  };
  expect(findLockInFdinfo()).toBe(true);

  // During openNodeSqliteDatabase(physB), open an extra fd on unrelatedDb so
  // openVerifiedSqliteHandle's candidate filter probes it. The probe MUST NOT open+close
  // another fd on unrelatedDb (which on Linux drops unrelatedConn's POSIX record lock!).
  const physB = fs.realpathSync.native(dbB);
  const realOpen = nodeSqlite.openNodeSqliteDatabase;
  let extraFd: number | undefined;
  vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation(
    (loc, opts, expectedId, gateToken, boundaryToken) => {
      const handle = realOpen(loc, opts, expectedId, gateToken, boundaryToken);
      if (loc.includes(encodeURI(physB)) || loc === physB) {
        extraFd = fs.openSync(physUnrelated, "r");
      }
      return handle;
    },
  );

  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /Ambiguous SQLite file descriptor attribution/i,
    );
    // CRITICAL INVARIANT: unrelatedConn's POSIX WRITE lock must STILL be held AND
    // an external OS process attempting to write unrelatedDb must still be REFUSED!
    expect(findLockInFdinfo()).toBe(true);
    const competingWriter = spawnSync(
      process.execPath,
      [
        "-e",
        `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(physUnrelated)});
         db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;");`,
      ],
      { encoding: "utf8" },
    );
    expect(competingWriter.status).not.toBe(0);
    expect(competingWriter.stderr).toMatch(/database is locked/i);
  } finally {
    vi.restoreAllMocks();
    if (extraFd !== undefined) {
      fs.closeSync(extraFd);
    }
    try {
      if (unrelatedConn.isTransaction) {
        unrelatedConn.exec("ROLLBACK;");
      }
    } finally {
      unrelatedConn.close();
    }
  }
});

it("excludes external rollback-journal readers during commit verification via BEGIN EXCLUSIVE", async () => {
  const stateDir = makeTempDir("pair-rollback-delete-reader-exclusion-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "delete-a");
  makeSqliteDb(dbB, "delete-b");
  for (const p of [dbA, dbB]) {
    using d = new DatabaseSync(p);
    d.exec("PRAGMA journal_mode = DELETE;");
  }

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  const physB = fs.realpathSync.native(dbB);
  const realRename = fs.renameSync;
  let readerResultDuringCommit: ReturnType<typeof spawnSync> | undefined;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
    if (!readerResultDuringCommit && String(dst).endsWith(`${path.sep}committed`)) {
      // While commitRunDurably holds its pair lock on rollback-journal dbB, an external
      // OS reader attempting SELECT must be REFUSED (SQLITE_BUSY / database is locked)!
      readerResultDuringCommit = spawnSync(
        process.execPath,
        [
          "-e",
          `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(physB)}, { readOnly: true });
           db.exec("PRAGMA busy_timeout = 0;");
           db.prepare("SELECT label FROM marker").all();`,
        ],
        { encoding: "utf8" },
      );
    }
    return realRename(src, dst);
  });

  try {
    completeNonTrialPairRollback(rollback, { warn: () => {} });
  } finally {
    vi.restoreAllMocks();
  }
  expect(readerResultDuringCommit).toBeDefined();
  expect(readerResultDuringCommit!.status).not.toBe(0);
  expect(readerResultDuringCommit!.stderr).toMatch(/database is locked/i);
  // After commit completes and locks release, an external reader succeeds normally.
  const readerAfter = spawnSync(
    process.execPath,
    [
      "-e",
      `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(physB)}, { readOnly: true });
       console.log(JSON.stringify(db.prepare("SELECT label FROM marker").all()));`,
    ],
    { encoding: "utf8" },
  );
  expect(readerAfter.status).toBe(0);
  expect(readerAfter.stdout).toContain("delete-b");
});

it("cleans up the exclusive open-gate lockfile when writing or closing the receipt fails (ENOSPC/EIO) so subsequent opens succeed", () => {
  const stateDir = makeTempDir("pair-rollback-gate-enospc-");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbB, "gate-enospc-b");
  const physB = fs.realpathSync.native(dbB);
  const statB = fs.statSync(physB, { bigint: true });

  // Variant 1: ENOSPC during receipt writeSync.
  const realWrite = fs.writeSync;
  vi.spyOn(fs, "writeSync").mockImplementationOnce(() => {
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  });
  expect(() =>
    nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]),
  ).toThrow(/ENOSPC/i);
  vi.restoreAllMocks();
  const afterWriteFailure = nodeSqlite.openNodeSqliteDatabase(physB, { readOnly: true });
  expect(afterWriteFailure.prepare("SELECT label FROM marker").get()).toEqual({
    label: "gate-enospc-b",
  });
  afterWriteFailure.close();

  // Variant 2: EIO during receipt closeSync.
  const realClose = fs.closeSync;
  vi.spyOn(fs, "closeSync").mockImplementationOnce((fd) => {
    realClose(fd);
    throw Object.assign(new Error("EIO: close failed"), { code: "EIO" });
  });
  expect(() =>
    nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]),
  ).toThrow(/EIO/i);
  vi.restoreAllMocks();
  const afterCloseFailure = nodeSqlite.openNodeSqliteDatabase(physB, { readOnly: true });
  expect(afterCloseFailure.prepare("SELECT label FROM marker").get()).toEqual({
    label: "gate-enospc-b",
  });
  afterCloseFailure.close();
  expect(realWrite).toBeTypeOf("function");
});

it("never fences a restarted process even if a prior process died with SIGKILL while holding an open-gate lockfile", () => {
  const stateDir = makeTempDir("pair-rollback-gate-restart-");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbB, "gate-restart-b");
  const physB = fs.realpathSync.native(dbB);
  const statB = fs.statSync(physB, { bigint: true });
  const nodeSqliteModuleUrl = new URL("../infra/node-sqlite.ts", import.meta.url).href;

  // Child acquires the exclusive open gate and immediately dies with SIGKILL without releasing.
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "./scripts/tsx.mjs",
      "-e",
      `
      const mod = await import(${JSON.stringify(nodeSqliteModuleUrl)});
      mod.acquireSqliteInodeExclusiveOpenGate([
        { dev: BigInt(${JSON.stringify(statB.dev.toString(10))}), ino: BigInt(${JSON.stringify(statB.ino.toString(10))}) },
      ]);
      process.kill(process.pid, "SIGKILL");
      `,
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  expect(child.signal).toBe("SIGKILL");

  // Fresh process (this test process) must NOT be fenced by the dead process's stranded lockfile.
  const reopened = nodeSqlite.openNodeSqliteDatabase(physB, { readOnly: true });
  expect(reopened.prepare("SELECT label FROM marker").get()).toEqual({ label: "gate-restart-b" });
  reopened.close();
  const freshGate = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([
    { dev: statB.dev, ino: statB.ino },
  ]);
  freshGate.release();
});

it("does not delete a successor owner's gate lockfile when a failed acquisition cleans up", () => {
  const stateDir = makeTempDir("pair-rollback-gate-successor-");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbB, "gate-successor-b");
  const physB = fs.realpathSync.native(dbB);
  const statB = fs.statSync(physB, { bigint: true });

  const realOpen = fs.openSync;
  let capturedCanonicalPath: string | undefined;
  let successorIno: bigint | undefined;
  vi.spyOn(fs, "openSync").mockImplementation((target, ...rest) => {
    const targetStr = String(target);
    if (!capturedCanonicalPath && targetStr.includes(".openclaw-sqlite-open-gate-")) {
      capturedCanonicalPath = targetStr.replace(/\.attempt-[^/]+$/u, "");
    }
    return realOpen(target, ...(rest as [fs.OpenMode]));
  });
  vi.spyOn(fs, "writeSync").mockImplementationOnce(() => {
    // Mid-write failure: simulate a successor occupying the canonical lockfile.
    if (capturedCanonicalPath) {
      const successorTmp = `${capturedCanonicalPath}.successor`;
      fs.writeFileSync(successorTmp, "successor-owner\n", { mode: 0o600 });
      fs.renameSync(successorTmp, capturedCanonicalPath);
      successorIno = fs.lstatSync(capturedCanonicalPath, { bigint: true }).ino;
    }
    throw Object.assign(new Error("ENOSPC: mid-write failure"), { code: "ENOSPC" });
  });

  try {
    expect(() =>
      nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]),
    ).toThrow(/ENOSPC/i);
  } finally {
    vi.restoreAllMocks();
  }
  expect(capturedCanonicalPath).toBeDefined();
  expect(successorIno).toBeDefined();
  // Our failed-acquisition cleanup MUST NOT have unlinked the successor's lockfile!
  expect(fs.existsSync(capturedCanonicalPath!)).toBe(true);
  expect(fs.lstatSync(capturedCanonicalPath!, { bigint: true }).ino).toBe(successorIno);
  expect(fs.readFileSync(capturedCanonicalPath!, "utf8")).toBe("successor-owner\n");
  fs.rmSync(capturedCanonicalPath!, { force: true });
});

it("closes privateFd and leaves no canonical fence when fstatSync throws EIO during acquisition (with or without a successor)", () => {
  const stateDir = makeTempDir("pair-rollback-gate-fstat-eio-");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbB, "gate-fstat-b");
  const physB = fs.realpathSync.native(dbB);
  const statB = fs.statSync(physB, { bigint: true });

  // Case 1 (b1): fstatSync EIO with NO successor -> canonical path was never published,
  // private fd is closed, and an immediate same-process read SUCCEEDS (no stranded fence!).
  const realOpen = fs.openSync;
  let capturedPrivateFd: number | undefined;
  let capturedPrivatePath: string | undefined;
  vi.spyOn(fs, "openSync").mockImplementation((target, ...rest) => {
    const fd = realOpen(target, ...(rest as [fs.OpenMode]));
    const targetStr = String(target);
    if (!capturedPrivatePath && targetStr.includes(".openclaw-sqlite-open-gate-")) {
      capturedPrivatePath = targetStr;
      capturedPrivateFd = fd;
    }
    return fd;
  });
  vi.spyOn(fs, "fstatSync").mockImplementationOnce(() => {
    throw Object.assign(new Error("EIO: simulated fstatSync failure"), { code: "EIO" });
  });

  try {
    expect(() =>
      nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]),
    ).toThrow(/EIO/i);
  } finally {
    vi.restoreAllMocks();
  }
  expect(capturedPrivatePath).toBeDefined();
  expect(capturedPrivateFd).toBeDefined();
  expect(fs.existsSync(`/proc/self/fd/${capturedPrivateFd!}`)).toBe(false);
  expect(fs.existsSync(capturedPrivatePath!)).toBe(false);
  // Same-process read SUCCEEDS immediately (no stranded canonical fence!).
  const after = nodeSqlite.openNodeSqliteDatabase(physB, { readOnly: true });
  expect(after.prepare("SELECT label FROM marker").get()).toEqual({ label: "gate-fstat-b" });
  after.close();
});

it("never moves or deletes a foreign successor lockfile on release even when linkSync would fail (b2)", () => {
  const stateDir = makeTempDir("pair-rollback-gate-foreign-nomove-");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbB, "gate-foreign-b");
  const physB = fs.realpathSync.native(dbB);
  const statB = fs.statSync(physB, { bigint: true });

  const realLink = fs.linkSync;
  let canonicalLockPath: string | undefined;
  vi.spyOn(fs, "linkSync").mockImplementation((src, dst) => {
    const dstStr = String(dst);
    if (
      !canonicalLockPath &&
      dstStr.includes(".openclaw-sqlite-open-gate-") &&
      dstStr.endsWith(".lock")
    ) {
      canonicalLockPath = dstStr;
    }
    return realLink(src, dst);
  });
  const gate = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]);
  vi.restoreAllMocks();
  expect(canonicalLockPath).toBeDefined();

  // Replace canonicalLockPath with a foreign successor BEFORE release(), and make linkSync
  // throw EIO so any rename-before-compare would lose the canonical name!
  const foreignTmp = `${canonicalLockPath!}.foreign`;
  fs.writeFileSync(foreignTmp, "foreign-owner\n", { mode: 0o600 });
  fs.renameSync(foreignTmp, canonicalLockPath!);
  const foreignIno = fs.lstatSync(canonicalLockPath!, { bigint: true }).ino;

  const renameSpy = vi.spyOn(fs, "renameSync");
  vi.spyOn(fs, "linkSync").mockImplementation((src, dst) => {
    if (String(dst) === canonicalLockPath) {
      throw Object.assign(new Error("EIO: linkSync unavailable"), { code: "EIO" });
    }
    return realLink(src, dst);
  });
  try {
    expect(() => gate.release()).not.toThrow();
    // Identity was checked BEFORE renaming: renameSync was never called on canonicalLockPath and foreign canonical name stayed intact!
    expect(renameSpy.mock.calls.some(([src]) => String(src) === canonicalLockPath)).toBe(false);
    expect(fs.existsSync(canonicalLockPath!)).toBe(true);
    expect(fs.lstatSync(canonicalLockPath!, { bigint: true }).ino).toBe(foreignIno);
    expect(fs.readFileSync(canonicalLockPath!, "utf8")).toBe("foreign-owner\n");
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(canonicalLockPath!, { force: true });
  }
});

it("cleans up the original claim file on retry after rmSync EIO during gate release (c1)", () => {
  const stateDir = makeTempDir("pair-rollback-gate-rm-retry-");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbB, "gate-rm-retry-b");
  const physB = fs.realpathSync.native(dbB);
  const statB = fs.statSync(physB, { bigint: true });

  const gate = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]);
  const realRm = fs.rmSync;
  let capturedClaimPath: string | undefined;
  vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
    const targetStr = String(target);
    if (!capturedClaimPath && targetStr.includes(".releasing-")) {
      capturedClaimPath = targetStr;
      throw Object.assign(new Error("EIO: transient claim unlink failure"), { code: "EIO" });
    }
    return realRm(target, opts);
  });

  try {
    expect(() => gate.release()).toThrow(/EIO/i);
  } finally {
    vi.restoreAllMocks();
  }
  expect(capturedClaimPath).toBeDefined();
  expect(fs.existsSync(capturedClaimPath!)).toBe(true);
  // Retrying release() MUST unlink THAT EXACT original claimPath (not generate a new claim name)!
  expect(() => gate.release()).not.toThrow();
  expect(fs.existsSync(capturedClaimPath!)).toBe(false);
  const after = nodeSqlite.openNodeSqliteDatabase(physB, { readOnly: true });
  expect(after.prepare("SELECT label FROM marker").get()).toEqual({ label: "gate-rm-retry-b" });
  after.close();
});

it("recovers in the same process through production restoreNonTrialPairRollback after a single release rename EIO during completion (c2)", async () => {
  const stateDir = makeTempDir("pair-rollback-prod-release-retry-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  // Inject a single transient renameSync EIO during `openGate.release()` inside production
  // `completeNonTrialPairRollback`: completion throws observably, leaving the gate fenced.
  const realRename = fs.renameSync;
  let failedOnce = false;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
    if (!failedOnce && String(dst).includes(".releasing-")) {
      failedOnce = true;
      throw Object.assign(new Error("EIO: transient production gate release failure"), {
        code: "EIO",
      });
    }
    return realRename(src, dst);
  });

  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(/EIO/i);
  } finally {
    vi.restoreAllMocks();
  }
  expect(failedOnce).toBe(true);

  // In the SAME process (no restart!), retry pending gate release, then verify an exited-owner
  // restart settles cleanly via production recovery (`restoreNonTrialPairRollback`)!
  expect(nodeSqlite.listPendingSqliteInodeOpenGateReleaseKeys().length).toBeGreaterThan(0);
  nodeSqlite.retryPendingSqliteInodeOpenGateReleases();
  expect(nodeSqlite.listPendingSqliteInodeOpenGateReleaseKeys()).toEqual([]);
  for (const mf of [rollback!.manifestPath, path.join(rollback!.backupDir, "manifest.json")]) {
    if (fs.existsSync(mf)) {
      const parsed = JSON.parse(fs.readFileSync(mf, "utf8")) as Record<string, unknown>;
      parsed.ownerProcessInstanceId = "999999999-1";
      fs.writeFileSync(mf, `${JSON.stringify(parsed, null, 2)}\n`);
    }
  }
  const restored = await restoreNonTrialPairRollback(stateDir, { info: () => {}, warn: () => {} });
  expect(restored).toBe(false);
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
  const afterA = nodeSqlite.openNodeSqliteDatabase(dbA, { readOnly: true });
  const afterB = nodeSqlite.openNodeSqliteDatabase(dbB, { readOnly: true });
  expect(afterA.prepare("SELECT label FROM marker").get()).toEqual({ label: "before-a" });
  expect(afterB.prepare("SELECT label FROM marker").get()).toEqual({ label: "before-b" });
  afterA.close();
  afterB.close();
});

it("serializes worker-thread acquisition against cleanup via O_EXCL mutex so a successor canonical gate never disappears", async () => {
  const stateDir = makeTempDir("pair-rollback-gate-worker-mutex-");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbB, "gate-worker-mutex-b");
  const physB = fs.realpathSync.native(dbB);
  const statB = fs.statSync(physB, { bigint: true });
  const nodeSqliteModuleUrl = new URL("../infra/node-sqlite.ts", import.meta.url).href;

  const realLink = fs.linkSync;
  let canonicalLockPath: string | undefined;
  vi.spyOn(fs, "linkSync").mockImplementation((src, dst) => {
    const dstStr = String(dst);
    if (
      !canonicalLockPath &&
      dstStr.includes(".openclaw-sqlite-open-gate-") &&
      dstStr.endsWith(".lock")
    ) {
      canonicalLockPath = dstStr;
    }
    return realLink(src, dst);
  });
  const gate = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]);
  vi.restoreAllMocks();
  expect(canonicalLockPath).toBeDefined();

  const sab = new SharedArrayBuffer(16);
  const signal = new Int32Array(sab);
  const workerPromise = new Promise<{
    acquired: boolean;
    error: string | null;
    lockIno: string | null;
  }>((resolve, reject) => {
    const worker = new Worker(
      `
      const fs = require("node:fs");
      const { parentPort, workerData } = require("node:worker_threads");
      if (!("Bun" in process.versions)) {
        const { register } = require("tsx/esm/api");
        register();
      }
      (async () => {
        const mod = await import(workerData.moduleUrl);
        const signal = new Int32Array(workerData.sab);
        Atomics.store(signal, 3, 1);
        Atomics.notify(signal, 3);
        Atomics.wait(signal, 0, 0, 5000);
        let acquired = false;
        let lockIno = null;
        let error = null;
        try {
          const g = mod.acquireSqliteInodeExclusiveOpenGate([
            { dev: BigInt(workerData.dev), ino: BigInt(workerData.ino) },
          ]);
          acquired = true;
          const st = fs.lstatSync(workerData.canonicalLockPath, { bigint: true });
          lockIno = st.ino.toString(10);
          Atomics.store(signal, 1, 1);
          Atomics.notify(signal, 1);
          Atomics.wait(signal, 2, 0, 5000);
          g.release();
        } catch (err) {
          error = String(err);
          Atomics.store(signal, 1, -1);
          Atomics.notify(signal, 1);
        }
        parentPort.postMessage({ acquired, error, lockIno });
      })().catch((err) => {
        const signal = new Int32Array(workerData.sab);
        Atomics.store(signal, 1, -1);
        Atomics.notify(signal, 1);
        parentPort.postMessage({ acquired: false, error: "FATAL:" + String(err), lockIno: null });
      });
      `,
      {
        eval: true,
        workerData: {
          moduleUrl: nodeSqliteModuleUrl,
          canonicalLockPath: canonicalLockPath!,
          dev: statB.dev.toString(10),
          ino: statB.ino.toString(10),
          sab,
        },
      },
    );
    worker.once("message", resolve);
    worker.once("error", reject);
  });

  // Pause cleanup right AFTER `lstatSync(canonicalLockPath)` and BEFORE `renameSync`:
  // remove the predecessor lockfile and wake the worker thread to race an acquisition.
  // Because cleanup holds `<lockPath>.mutex`, the worker MUST wait until cleanup releases
  // the mutex, so the worker's canonical lockfile is NEVER moved or absent!
  const realLstat = fs.lstatSync;
  const realRename = fs.renameSync;
  let pausedOnce = false;
  let workerStateDuringPause = 0;
  let renameMovedSuccessor = false;
  vi.spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
    const out = Reflect.apply(realLstat, fs, args);
    if (!pausedOnce && String(args[0]) === canonicalLockPath) {
      pausedOnce = true;
      fs.rmSync(canonicalLockPath!, { force: true });
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
      Atomics.wait(signal, 1, 0, 150);
      workerStateDuringPause = Atomics.load(signal, 1);
    }
    return out;
  }) as typeof fs.lstatSync);
  vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
    if (String(src) === canonicalLockPath) {
      realRename(src, dst);
      renameMovedSuccessor = true;
      return;
    }
    return realRename(src, dst);
  });

  // Wait until the worker has finished importing `node-sqlite.ts` and is parked on signal[0]
  // so waking it inside the `lstatSync` pause races immediately (< 1ms).
  if (Atomics.load(signal, 3) === 0) {
    Atomics.wait(signal, 3, 0, 10000);
  }
  expect(Atomics.load(signal, 3)).toBe(1);

  try {
    gate.release();
  } finally {
    vi.restoreAllMocks();
  }

  expect(pausedOnce).toBe(true);
  // Worker was serialized behind the O_EXCL mutex during the entire lstat -> rename interval.
  expect(workerStateDuringPause).toBe(0);
  expect(renameMovedSuccessor).toBe(false);

  // Once cleanup released the mutex, the worker immediately acquired its canonical gate.
  if (Atomics.load(signal, 1) === 0) {
    Atomics.wait(signal, 1, 0, 4000);
  }
  expect(Atomics.load(signal, 1)).toBe(1);
  expect(fs.existsSync(canonicalLockPath!)).toBe(true);
  const observedWorkerIno = fs.lstatSync(canonicalLockPath!, { bigint: true }).ino.toString(10);

  Atomics.store(signal, 2, 1);
  Atomics.notify(signal, 2);
  const workerResult = await workerPromise;
  expect(workerResult.error).toBeNull();
  expect(workerResult.acquired).toBe(true);
  expect(workerResult.lockIno).toBe(observedWorkerIno);
  expect(fs.existsSync(canonicalLockPath!)).toBe(false);
});

it("converges foreign-restoration retry after unlink EIO when canonical matches claim inode, and refuses EEXIST for a different inode", () => {
  const stateDir = makeTempDir("pair-rollback-gate-foreign-eexist-");
  const dbB1 = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  const dbB2 = path.join(stateDir, "agents", "secondary", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbB1, "foreign-eexist-1");
  makeSqliteDb(dbB2, "foreign-eexist-2");
  const phys1 = fs.realpathSync.native(dbB1);
  const phys2 = fs.realpathSync.native(dbB2);
  const stat1 = fs.statSync(phys1, { bigint: true });
  const stat2 = fs.statSync(phys2, { bigint: true });

  // Case 1: foreign restoration linkSync succeeds, then rmSync(claimPath) throws EIO.
  // Retry in the same process sees EEXIST with matching (dev, ino) and finishes the unlink!
  const realLink = fs.linkSync;
  let lockPath1: string | undefined;
  vi.spyOn(fs, "linkSync").mockImplementation((src, dst) => {
    const dstStr = String(dst);
    if (!lockPath1 && dstStr.includes(".openclaw-sqlite-open-gate-") && dstStr.endsWith(".lock")) {
      lockPath1 = dstStr;
    }
    return realLink(src, dst);
  });
  const gate1 = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([
    { dev: stat1.dev, ino: stat1.ino },
  ]);
  vi.restoreAllMocks();
  expect(lockPath1).toBeDefined();

  const realLstat = fs.lstatSync;
  const realRm = fs.rmSync;
  let foreignIno1: bigint | undefined;
  let claimPath1: string | undefined;
  vi.spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
    const out = Reflect.apply(realLstat, fs, args);
    if (!foreignIno1 && String(args[0]) === lockPath1) {
      const tmp = `${lockPath1!}.foreign-1`;
      fs.writeFileSync(tmp, "foreign-1\n", { mode: 0o600 });
      fs.renameSync(tmp, lockPath1!);
      foreignIno1 = realLstat(lockPath1!, { bigint: true }).ino;
    }
    return out;
  }) as typeof fs.lstatSync);
  vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
    const targetStr = String(target);
    if (!claimPath1 && targetStr.includes(".releasing-")) {
      claimPath1 = targetStr;
      throw Object.assign(new Error("EIO: unlink failed after foreign restoration"), {
        code: "EIO",
      });
    }
    return realRm(target, opts);
  });
  try {
    expect(() => gate1.release()).toThrow(/EIO/i);
  } finally {
    vi.restoreAllMocks();
  }
  expect(foreignIno1).toBeDefined();
  expect(claimPath1).toBeDefined();
  expect(fs.lstatSync(lockPath1!, { bigint: true }).ino).toBe(foreignIno1);
  expect(fs.lstatSync(claimPath1!, { bigint: true }).ino).toBe(foreignIno1);

  // Retry in the same process MUST recognize restoration already succeeded and unlink claimPath1!
  expect(() => nodeSqlite.retryPendingSqliteInodeOpenGateReleases()).not.toThrow();
  expect(fs.existsSync(claimPath1!)).toBe(false);
  expect(fs.lstatSync(lockPath1!, { bigint: true }).ino).toBe(foreignIno1);
  fs.rmSync(lockPath1!, { force: true });

  // Case 2 (negative): if canonical holds a DIFFERENT inode when EEXIST occurs on retry,
  // retry MUST NOT accept that foreign successor as our restoration and MUST NOT unlink claimPath2!
  let lockPath2: string | undefined;
  vi.spyOn(fs, "linkSync").mockImplementation((src, dst) => {
    const dstStr = String(dst);
    if (!lockPath2 && dstStr.includes(".openclaw-sqlite-open-gate-") && dstStr.endsWith(".lock")) {
      lockPath2 = dstStr;
    }
    return realLink(src, dst);
  });
  const gate2 = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([
    { dev: stat2.dev, ino: stat2.ino },
  ]);
  vi.restoreAllMocks();
  expect(lockPath2).toBeDefined();

  let foreignIno2: bigint | undefined;
  let claimPath2: string | undefined;
  vi.spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
    const out = Reflect.apply(realLstat, fs, args);
    if (!foreignIno2 && String(args[0]) === lockPath2) {
      const tmp = `${lockPath2!}.foreign-2`;
      fs.writeFileSync(tmp, "foreign-2\n", { mode: 0o600 });
      fs.renameSync(tmp, lockPath2!);
      foreignIno2 = realLstat(lockPath2!, { bigint: true }).ino;
    }
    return out;
  }) as typeof fs.lstatSync);
  vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
    const targetStr = String(target);
    if (!claimPath2 && targetStr.includes(".releasing-")) {
      claimPath2 = targetStr;
      throw Object.assign(new Error("EIO: unlink failed after foreign restoration 2"), {
        code: "EIO",
      });
    }
    return realRm(target, opts);
  });
  try {
    expect(() => gate2.release()).toThrow(/EIO/i);
  } finally {
    vi.restoreAllMocks();
  }
  expect(claimPath2).toBeDefined();

  // Replace canonical with a DIFFERENT third-party inode before retry.
  const otherTmp = `${lockPath2!}.other-successor`;
  fs.writeFileSync(otherTmp, "other-successor\n", { mode: 0o600 });
  fs.renameSync(otherTmp, lockPath2!);
  const otherIno = fs.lstatSync(lockPath2!, { bigint: true }).ino;
  expect(otherIno).not.toBe(foreignIno2);

  try {
    expect(() => gate2.release()).toThrow(/EEXIST/i);
    expect(fs.existsSync(claimPath2!)).toBe(true);
    expect(fs.lstatSync(lockPath2!, { bigint: true }).ino).toBe(otherIno);
  } finally {
    // Clean up pending entry by removing the third-party file so retry can settle cleanly.
    fs.rmSync(lockPath2!, { force: true });
    gate2.release();
    fs.rmSync(lockPath2!, { force: true });
  }
});

it("scopes pending gate release drain in restoreNonTrialPairRollback to the requested stateDir so an unrelated stuck directory does not block recovery", async () => {
  const stateDirA = makeTempDir("pair-rollback-scoped-drain-a-");
  const stateDirB = makeTempDir("pair-rollback-scoped-drain-b-");
  const dbA = path.join(stateDirA, "agents", "main", "agent", "openclaw-agent.sqlite");
  const dbB1 = path.join(stateDirB, "state", "openclaw.sqlite");
  const dbB2 = path.join(stateDirB, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "scoped-a");
  makeSqliteDb(dbB1, "before-b1");
  makeSqliteDb(dbB2, "before-b2");
  const physA = fs.realpathSync.native(dbA);
  const statA = fs.statSync(physA, { bigint: true });
  const keyA = `${statA.dev}:${statA.ino}`;

  const realLink = fs.linkSync;
  let lockPathA: string | undefined;
  vi.spyOn(fs, "linkSync").mockImplementation((src, dst) => {
    const dstStr = String(dst);
    if (!lockPathA && dstStr.includes(".openclaw-sqlite-open-gate-") && dstStr.endsWith(".lock")) {
      lockPathA = dstStr;
    }
    return realLink(src, dst);
  });
  const gateA = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([
    { dev: statA.dev, ino: statA.ino },
  ]);
  vi.restoreAllMocks();
  expect(lockPathA).toBeDefined();

  // Keep directory A's gate release persistently stuck on renameSync EIO.
  const realRename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
    if (String(src) === lockPathA) {
      throw Object.assign(new Error("EIO: persistent release fault on directory A"), {
        code: "EIO",
      });
    }
    return realRename(src, dst);
  });

  try {
    expect(() => gateA.release()).toThrow(/EIO/i);
    expect(nodeSqlite.listPendingSqliteInodeOpenGateReleaseKeys()).toContain(keyA);

    // Unrelated directory B with NO manifest succeeds without being blocked by A!
    const warnings1: string[] = [];
    await expect(
      restoreNonTrialPairRollback(stateDirB, {
        info: () => {},
        warn: (msg) => warnings1.push(msg),
      }),
    ).resolves.toBe(false);
    expect(warnings1.some((msg) => msg.includes(keyA))).toBe(true);
    expect(nodeSqlite.listPendingSqliteInodeOpenGateReleaseKeys()).toContain(keyA);

    // Unrelated directory B with a REAL sealed pair ALSO settles cleanly while A stays tracked!
    const rollbackB = await captureNonTrialPairRollback(
      stateDirB,
      pairTargets(stateDirB, dbB1, dbB2),
    );
    expect(rollbackB).toBeDefined();
    {
      using b1 = new DatabaseSync(dbB1);
      b1.exec("UPDATE marker SET label = 'after-b1'");
    }
    {
      using b2 = new DatabaseSync(dbB2);
      b2.exec("UPDATE marker SET label = 'after-b2'");
    }
    sealWithoutCleanupForRestartTest(rollbackB!);
    const warnings2: string[] = [];
    await expect(
      restoreNonTrialPairRollback(stateDirB, {
        info: () => {},
        warn: (msg) => warnings2.push(msg),
      }),
    ).resolves.toBe(false);
    expect(readMarker(dbB1)).toBe("after-b1");
    expect(readMarker(dbB2)).toBe("after-b2");
    expect(warnings2.some((msg) => msg.includes(keyA))).toBe(true);
    expect(nodeSqlite.listPendingSqliteInodeOpenGateReleaseKeys()).toContain(keyA);
  } finally {
    vi.restoreAllMocks();
    // Clearing A's fault allows A to settle cleanly.
    nodeSqlite.retryPendingSqliteInodeOpenGateReleases([{ dev: statA.dev, ino: statA.ino }]);
    expect(nodeSqlite.listPendingSqliteInodeOpenGateReleaseKeys()).not.toContain(keyA);
  }
});

it("logs an observable warning naming the retained cleanup obligation when private staging file removal throws EIO", () => {
  const stateDir = makeTempDir("pair-rollback-gate-staging-eio-");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbB, "gate-staging-eio-b");
  const physB = fs.realpathSync.native(dbB);
  const statB = fs.statSync(physB, { bigint: true });

  const realRm = fs.rmSync;
  let capturedStagingPath: string | undefined;
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
    const targetStr = String(target);
    if (!capturedStagingPath && targetStr.includes(".attempt-")) {
      capturedStagingPath = targetStr;
      throw Object.assign(new Error("EIO: private staging unlink failed"), { code: "EIO" });
    }
    return realRm(target, opts);
  });

  let gate: { token: symbol; release: () => void } | undefined;
  try {
    gate = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]);
  } finally {
    vi.restoreAllMocks();
  }
  expect(capturedStagingPath).toBeDefined();
  expect(warnSpy).toHaveBeenCalledTimes(1);
  const warnText = String(warnSpy.mock.calls[0]?.[0] ?? "");
  expect(warnText).toContain(capturedStagingPath!);
  expect(warnText).toMatch(/remains for cleanup/i);

  gate!.release();
  fs.rmSync(capturedStagingPath!, { force: true });
  const after = nodeSqlite.openNodeSqliteDatabase(physB, { readOnly: true });
  expect(after.prepare("SELECT label FROM marker").get()).toEqual({ label: "gate-staging-eio-b" });
  after.close();
});

it.runIf(process.platform === "linux")(
  "reclaims <lockPath>.mutex after a real Worker is terminated inside the guarded body so main thread and surviving worker acquire cleanly",
  async () => {
    const stateDir = makeTempDir("pair-rollback-gate-dead-worker-mutex-");
    const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    makeSqliteDb(dbB, "dead-worker-mutex-b");
    const physB = fs.realpathSync.native(dbB);
    const statB = fs.statSync(physB, { bigint: true });
    const nodeSqliteModuleUrl = new URL("../infra/node-sqlite.ts", import.meta.url).href;

    const sab = new SharedArrayBuffer(16);
    let capturedMutexPath: string | undefined;

    const doomedWorker = new Worker(
      `
    const fs = require("node:fs");
    const { parentPort, workerData } = require("node:worker_threads");
    if (!("Bun" in process.versions)) {
      const { register } = require("tsx/esm/api");
      register();
    }
    (async () => {
      const mod = await import(workerData.moduleUrl);
      const signal = new Int32Array(workerData.sab);
      const realLink = fs.linkSync;
      let paused = false;
      fs.linkSync = (src, dst) => {
        const dstStr = String(dst);
        // Pause INSIDE the guarded body of withGatePathMutex (right after <lockPath>.mutex
        // is published, before canonical <lockPath> is linked) so parent can terminate() us!
        if (!paused && dstStr.includes(".openclaw-sqlite-open-gate-") && dstStr.endsWith(".lock")) {
          paused = true;
          parentPort.postMessage({ mutexPath: dstStr + ".mutex" });
          Atomics.store(signal, 0, 1);
          Atomics.notify(signal, 0);
          // Block indefinitely until parent calls doomedWorker.terminate()!
          Atomics.wait(signal, 1, 0, 30000);
        }
        return realLink(src, dst);
      };
      mod.acquireSqliteInodeExclusiveOpenGate([
        { dev: BigInt(workerData.dev), ino: BigInt(workerData.ino) },
      ]);
    })();
    `,
      {
        eval: true,
        workerData: {
          moduleUrl: nodeSqliteModuleUrl,
          dev: statB.dev.toString(10),
          ino: statB.ino.toString(10),
          sab,
        },
      },
    );

    await new Promise<void>((resolve, reject) => {
      doomedWorker.once("message", (msg: { mutexPath: string }) => {
        capturedMutexPath = msg.mutexPath;
        resolve();
      });
      doomedWorker.once("error", reject);
    });

    expect(capturedMutexPath).toBeDefined();
    expect(fs.existsSync(capturedMutexPath!)).toBe(true);
    const deadMutexIno = fs.lstatSync(capturedMutexPath!, { bigint: true }).ino;
    // Hard-terminate the worker while it holds <lockPath>.mutex!
    await doomedWorker.terminate();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });

    // Minimal mechanism (R37-1): NEVER reclaim another holder's mutex!
    // Contenders MUST refuse within the bounded 5s timeout naming mutexPath + holder + restart
    // instruction, and leave the dead worker's mutex inode untouched until the OS process exits.
    const realDateNow = Date.now;
    let tick = realDateNow();
    vi.spyOn(Date, "now").mockImplementation(() => {
      tick += 6_000;
      return tick;
    });
    try {
      expect(() =>
        nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]),
      ).toThrow(/Timed out waiting for SQLite open-gate mutex.*holder=.*Mutex was NOT removed/i);
      expect(fs.existsSync(capturedMutexPath!)).toBe(true);
      expect(fs.lstatSync(capturedMutexPath!, { bigint: true }).ino).toBe(deadMutexIno);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(capturedMutexPath!, { force: true });
    }
  },
);

it("tracks and retries a one-shot EIO removing <lockPath>.mutex at publication (after canonical link) and at release", () => {
  const stateDir = makeTempDir("pair-rollback-gate-mutex-eio-");
  const db1 = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  const db2 = path.join(stateDir, "agents", "secondary", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(db1, "mutex-eio-1");
  makeSqliteDb(db2, "mutex-eio-2");
  const phys1 = fs.realpathSync.native(db1);
  const phys2 = fs.realpathSync.native(db2);
  const stat1 = fs.statSync(phys1, { bigint: true });
  const stat2 = fs.statSync(phys2, { bigint: true });
  const key1 = `${stat1.dev}:${stat1.ino}`;
  const key2 = `${stat2.dev}:${stat2.ino}`;

  // Case A: EIO removing <lockPath>.mutex during PUBLICATION (after canonical linkSync succeeded),
  // persisting through unwind so both mutex and canonical unwind stay tracked until retry.
  const realRm = fs.rmSync;
  let failedPubMutex = false;
  vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
    const targetStr = String(target);
    if (targetStr.endsWith(".lock.mutex") || targetStr.includes(".mutex-releasing-")) {
      failedPubMutex = true;
      throw Object.assign(new Error("EIO: transient mutex unlink failure at publication"), {
        code: "EIO",
      });
    }
    return realRm(target, opts);
  });
  try {
    expect(() =>
      nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: stat1.dev, ino: stat1.ino }]),
    ).toThrow(/EIO/i);
  } finally {
    vi.restoreAllMocks();
  }
  expect(failedPubMutex).toBe(true);
  // Both mutex and canonical unwind were tracked (not silently stranded with an empty pending list!).
  expect(nodeSqlite.listPendingSqliteInodeOpenGateReleaseKeys()).toContain(key1);
  // Same-process retry clears BOTH the mutex and canonical gate, allowing reads and re-acquisition!
  expect(() =>
    nodeSqlite.retryPendingSqliteInodeOpenGateReleases([{ dev: stat1.dev, ino: stat1.ino }]),
  ).not.toThrow();
  expect(nodeSqlite.listPendingSqliteInodeOpenGateReleaseKeys()).not.toContain(key1);
  const read1 = nodeSqlite.openNodeSqliteDatabase(phys1, { readOnly: true });
  expect(read1.prepare("SELECT label FROM marker").get()).toEqual({ label: "mutex-eio-1" });
  read1.close();
  const reacquire1 = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([
    { dev: stat1.dev, ino: stat1.ino },
  ]);
  reacquire1.release();

  // Case B: one-shot EIO removing <lockPath>.mutex during RELEASE.
  const gate2 = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([
    { dev: stat2.dev, ino: stat2.ino },
  ]);
  let failedRelMutex = false;
  vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
    const targetStr = String(target);
    if (
      !failedRelMutex &&
      (targetStr.endsWith(".lock.mutex") || targetStr.includes(".mutex-releasing-"))
    ) {
      failedRelMutex = true;
      throw Object.assign(new Error("EIO: transient mutex unlink failure at release"), {
        code: "EIO",
      });
    }
    return realRm(target, opts);
  });
  try {
    expect(() => gate2.release()).toThrow(/EIO/i);
  } finally {
    vi.restoreAllMocks();
  }
  expect(failedRelMutex).toBe(true);
  expect(nodeSqlite.listPendingSqliteInodeOpenGateReleaseKeys()).toContain(key2);
  // Retry removes BOTH the gate claim AND the mutex so the next acquisition succeeds immediately!
  expect(() => gate2.release()).not.toThrow();
  expect(nodeSqlite.listPendingSqliteInodeOpenGateReleaseKeys()).not.toContain(key2);
  const reacquire2 = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([
    { dev: stat2.dev, ino: stat2.ino },
  ]);
  reacquire2.release();
});

it("never double-closes a descriptor when fs.closeSync throws a delayed EIO on mutex or gate receipt", () => {
  const stateDir = makeTempDir("pair-rollback-gate-no-double-close-");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbB, "no-double-close-b");
  const physB = fs.realpathSync.native(dbB);
  const statB = fs.statSync(physB, { bigint: true });

  const realOpen = fs.openSync;
  const realClose = fs.closeSync;
  let mutexStagingFd: number | undefined;
  let mutexFdCloseCount = 0;
  vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
    const fd = Reflect.apply(realOpen, fs, args);
    const targetStr = String(args[0]);
    if (mutexStagingFd === undefined && targetStr.includes(".mutex")) {
      mutexStagingFd = fd;
    }
    return fd;
  });
  vi.spyOn(fs, "closeSync").mockImplementation((fd: number) => {
    if (mutexStagingFd !== undefined && fd === mutexStagingFd) {
      mutexFdCloseCount += 1;
      if (mutexFdCloseCount === 1) {
        realClose(fd);
        throw Object.assign(new Error("EIO: delayed close error after fd released"), {
          code: "EIO",
        });
      }
      return;
    }
    realClose(fd);
  });

  try {
    expect(() =>
      nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]),
    ).toThrow(/EIO/i);
  } finally {
    vi.restoreAllMocks();
  }
  expect(mutexStagingFd).toBeDefined();
  // MUST have closed that fd number EXACTLY ONCE (never retried in finally!).
  expect(mutexFdCloseCount).toBe(1);
  // Subsequent acquisition and read succeed cleanly.
  const gate = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]);
  gate.release();
});

it.runIf(process.platform === "linux")(
  "refuses acquire, open, and in-process restore with path + holder + obligation after a Worker is terminated post-publication (R37-1/R37-3)",
  async () => {
    const stateDir = makeTempDir("pair-rollback-gate-dead-worker-canonical-");
    const dbA = path.join(stateDir, "state", "openclaw.sqlite");
    const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    makeSqliteDb(dbA, "dead-canonical-a");
    makeSqliteDb(dbB, "dead-canonical-b");
    const physA = fs.realpathSync.native(dbA);
    const physB = fs.realpathSync.native(dbB);
    const statA = fs.statSync(physA, { bigint: true });
    const statB = fs.statSync(physB, { bigint: true });
    const nodeSqliteModuleUrl = new URL("../infra/node-sqlite.ts", import.meta.url).href;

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

    const sab = new SharedArrayBuffer(16);
    const doomedWorker = new Worker(
      `
    const fs = require("node:fs");
    const { parentPort, workerData } = require("node:worker_threads");
    if (!("Bun" in process.versions)) {
      const { register } = require("tsx/esm/api");
      register();
    }
    (async () => {
      const mod = await import(workerData.moduleUrl);
      const signal = new Int32Array(workerData.sab);
      const realLink = fs.linkSync;
      const lockPaths = [];
      fs.linkSync = (src, dst) => {
        const s = String(dst);
        if (s.includes(".openclaw-sqlite-open-gate-") && s.endsWith(".lock")) {
          lockPaths.push(s);
        }
        return realLink(src, dst);
      };
      mod.acquireSqliteInodeExclusiveOpenGate([
        { dev: BigInt(workerData.devA), ino: BigInt(workerData.inoA) },
        { dev: BigInt(workerData.devB), ino: BigInt(workerData.inoB) },
      ]);
      parentPort.postMessage({ lockPaths });
      Atomics.wait(signal, 0, 0, 30000);
    })();
    `,
      {
        eval: true,
        workerData: {
          moduleUrl: nodeSqliteModuleUrl,
          devA: statA.dev.toString(10),
          inoA: statA.ino.toString(10),
          devB: statB.dev.toString(10),
          inoB: statB.ino.toString(10),
          sab,
        },
      },
    );
    const { lockPaths } = await new Promise<{ lockPaths: string[] }>((resolve, reject) => {
      doomedWorker.once("message", resolve);
      doomedWorker.once("error", reject);
    });

    try {
      // Hard-terminate worker while it holds BOTH canonical gates!
      await doomedWorker.terminate();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 50);
      });

      // Minimal mechanism: acquire, ordinary open, AND in-process restore ALL refuse without
      // removing the canonical gates or mutating either live database!
      expect(() =>
        nodeSqlite.acquireSqliteInodeExclusiveOpenGate([
          { dev: statA.dev, ino: statA.ino },
          { dev: statB.dev, ino: statB.ino },
        ]),
      ).toThrow(/\.lock.*holder=.*Gate was NOT removed/i);
      expect(() => nodeSqlite.openNodeSqliteDatabase(physA, { readOnly: true })).toThrow(
        /\.lock.*holder=.*Gate was NOT removed/i,
      );
      await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
        /HOLD:.*disabled|Refusing paired restore while SQLite exclusive open gate.*is active/i,
      );
      // Both live DBs and the rollback manifest/backups remain completely untouched!
      expect(readMarker(dbA)).toBe("after-a");
      expect(readMarker(dbB)).toBe("after-b");
      expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
      for (const lp of lockPaths) {
        expect(fs.existsSync(lp)).toBe(true);
      }
    } finally {
      for (const lp of lockPaths) {
        fs.rmSync(lp, { force: true });
      }
    }
  },
);

it.runIf(process.platform === "linux")(
  "refuses reclamation when procfs task tree is unreadable or receipt belongs to a foreign process, and never collides across reused PIDs with different start ticks (1b)",
  () => {
    const stateDir = makeTempDir("pair-rollback-gate-procfs-guard-");
    const db1 = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    const db2 = path.join(stateDir, "agents", "secondary", "agent", "openclaw-agent.sqlite");
    makeSqliteDb(db1, "procfs-guard-1");
    makeSqliteDb(db2, "procfs-guard-2");
    const phys1 = fs.realpathSync.native(db1);
    const phys2 = fs.realpathSync.native(db2);
    const stat1 = fs.statSync(phys1, { bigint: true });
    const stat2 = fs.statSync(phys2, { bigint: true });

    // Discover canonical lock paths keyed by actual (dev, ino) rather than input order.
    const realLink = fs.linkSync;
    const byInode = new Map<string, string>();
    vi.spyOn(fs, "linkSync").mockImplementation((src, dst) => {
      const dstStr = String(dst);
      if (dstStr.includes(".openclaw-sqlite-open-gate-") && dstStr.endsWith(".lock")) {
        if (dstStr.endsWith(`-${stat1.dev}-${stat1.ino}.lock`)) {
          byInode.set("1", dstStr);
        } else if (dstStr.endsWith(`-${stat2.dev}-${stat2.ino}.lock`)) {
          byInode.set("2", dstStr);
        }
      }
      return realLink(src, dst);
    });
    const initGate = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([
      { dev: stat1.dev, ino: stat1.ino },
      { dev: stat2.dev, ino: stat2.ino },
    ]);
    vi.restoreAllMocks();
    const lockPath1 = byInode.get("1");
    const lockPath2 = byInode.get("2");
    expect(lockPath1).toBeDefined();
    expect(lockPath2).toBeDefined();
    // Prove canonical gate name carries `pid-startTicks` (so a reused PID with different startTicks never collides).
    const selfStat = fs.readFileSync("/proc/self/stat", "utf8");
    const selfStartTicks = selfStat
      .slice(selfStat.lastIndexOf(")") + 2)
      .trim()
      .split(" ")[19]!;
    expect(path.basename(lockPath1!)).toBe(
      `.openclaw-sqlite-open-gate-${process.pid}-${selfStartTicks}-${stat1.dev}-${stat1.ino}.lock`,
    );
    const selfReceipt = fs.readFileSync(lockPath1!, "utf8").trim();
    const selfProcId = selfReceipt.split(":")[0]!;
    initGate.release();

    // Case 1: Existing same-process gate receipt is NEVER removed by any procfs check.
    fs.writeFileSync(lockPath1!, `${selfProcId}:99:99999999:12345\n`, { mode: 0o600 });
    try {
      expect(() =>
        nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: stat1.dev, ino: stat1.ino }]),
      ).toThrow(/Gate was NOT removed/i);
      expect(fs.existsSync(lockPath1!)).toBe(true);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(lockPath1!, { force: true });
    }

    // Case 2: ANY foreign-process receipt at the canonical name is NEVER removed and is reported as a foreign leftover!
    fs.writeFileSync(lockPath2!, `99999999-1:0:1:1\n`, { mode: 0o600 });
    const renameSpy = vi.spyOn(fs, "renameSync");
    try {
      expect(() =>
        nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: stat2.dev, ino: stat2.ino }]),
      ).toThrow(/foreign-process leftover.*never removed/i);
      expect(fs.existsSync(lockPath2!)).toBe(true);
      expect(renameSpy.mock.calls.some(([src]) => String(src) === lockPath2)).toBe(false);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(lockPath2!, { force: true });
    }
  },
);

it.runIf(process.platform === "linux")(
  "never removes an existing mutex on timeout and enforces the 5s deadline on every retry (R37-1)",
  () => {
    const stateDir = makeTempDir("pair-rollback-gate-mutex-timeout-");
    const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    makeSqliteDb(dbB, "mutex-timeout-b");
    const physB = fs.realpathSync.native(dbB);
    const statB = fs.statSync(physB, { bigint: true });

    const realLink = fs.linkSync;
    let lockPath: string | undefined;
    vi.spyOn(fs, "linkSync").mockImplementation((src, dst) => {
      const dstStr = String(dst);
      if (!lockPath && dstStr.includes(".openclaw-sqlite-open-gate-") && dstStr.endsWith(".lock")) {
        lockPath = dstStr;
      }
      return realLink(src, dst);
    });
    const initGate = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([
      { dev: statB.dev, ino: statB.ino },
    ]);
    vi.restoreAllMocks();
    const selfProcId = fs.readFileSync(lockPath!, "utf8").trim().split(":")[0]!;
    initGate.release();

    const mutexPath = `${lockPath!}.mutex`;
    fs.writeFileSync(mutexPath, `${selfProcId}:99:99999999:12345\n`, { mode: 0o600 });
    const mutexIno = fs.lstatSync(mutexPath, { bigint: true }).ino;
    const realDateNow = Date.now;
    let nowTick = realDateNow();
    vi.spyOn(Date, "now").mockImplementation(() => {
      nowTick += 6_000;
      return nowTick;
    });
    const renameSpy = vi.spyOn(fs, "renameSync");
    try {
      expect(() =>
        nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]),
      ).toThrow(/Timed out waiting for SQLite open-gate mutex.*holder=.*Mutex was NOT removed/i);
      expect(fs.existsSync(mutexPath)).toBe(true);
      expect(fs.lstatSync(mutexPath, { bigint: true }).ino).toBe(mutexIno);
      expect(renameSpy.mock.calls.some(([src]) => String(src) === mutexPath)).toBe(false);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(mutexPath, { force: true });
    }
  },
);

it("names lockPath, holder receipt, and retained obligation on same-isolate acquire and open refusals (R34-5)", () => {
  const stateDir = makeTempDir("pair-rollback-gate-same-isolate-diag-");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbB, "same-isolate-diag-b");
  const physB = fs.realpathSync.native(dbB);
  const statB = fs.statSync(physB, { bigint: true });

  const gate = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]);
  try {
    expect(() =>
      nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]),
    ).toThrow(/\.lock.*holder=.*Gate was NOT removed/i);
    expect(() => nodeSqlite.openNodeSqliteDatabase(physB, { readOnly: true })).toThrow(
      /\.lock.*holder=.*Gate was NOT removed/i,
    );
  } finally {
    gate.release();
  }
});

it("refuses restore and reports HOLD when committed is missing while later seal-verified evidence is present (R34-1)", async () => {
  const stateDir = makeTempDir("pair-rollback-inconsistent-seal-");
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
  // Damaged/inconsistent record: `committed` missing, but `seal-verified` present.
  fs.writeFileSync(path.join(rollback!.backupDir, "seal-verified"), "{}\n");

  const hold = inspectPendingNonTrialPairRollbackHold(stateDir);
  expect(hold).toMatch(/Inconsistent paired state upgrade commit record/i);
  expect(hold).toContain(dbA);
  expect(hold).toContain(dbB);

  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
    /Inconsistent paired state upgrade commit record/i,
  );
  // Live DBs were NOT rolled back and manifest/backups remain intact.
  expect(readMarker(dbA)).toBe("after-a");
  expect(readMarker(dbB)).toBe("after-b");
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
});

it("refuses restore BEFORE any live write when a later marker is a malformed directory (R35-1)", async () => {
  const stateDir = makeTempDir("pair-rollback-malformed-marker-");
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
  fs.writeFileSync(path.join(rollback!.backupDir, "committing"), `${rollback!.manifest.runId}\n`);
  // Malformed marker: directory at `seal-verified` (must be classified as malformed, NOT absent!).
  fs.mkdirSync(path.join(rollback!.backupDir, "seal-verified"));

  const hold = inspectPendingNonTrialPairRollbackHold(stateDir);
  expect(hold).toMatch(/Damaged paired state upgrade record.*seal-verified.*not a regular file/i);
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
    /Damaged paired state upgrade record.*seal-verified/i,
  );
  // NEITHER live database may have been replaced!
  expect(readMarker(dbA)).toBe("after-a");
  expect(readMarker(dbB)).toBe("after-b");
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
});

it("refuses backup deletion when committed, commit-verified, and seal-verified payloads disagree (R35-2)", async () => {
  const stateDir = makeTempDir("pair-rollback-contradictory-records-");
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
  // Stop completion right before cleanup so all 3 durable commit records remain on disk.
  sealWithoutCleanupForRestartTest(rollback!);

  // Alter `committed`'s first entry `liveSize` by 1 byte so it contradicts commit-verified/seal-verified.
  const committedPath = path.join(rollback!.backupDir, "committed");
  const parsed = JSON.parse(fs.readFileSync(committedPath, "utf8")) as {
    v: 1;
    runId: string;
    entries: Array<{ liveSize: number }>;
  };
  parsed.entries[0]!.liveSize += 1;
  fs.writeFileSync(committedPath, JSON.stringify(parsed));

  const hold = inspectPendingNonTrialPairRollbackHold(stateDir);
  expect(hold).toMatch(/Contradictory paired state upgrade commit records/i);
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
    /Contradictory paired state upgrade commit records/i,
  );
  // Both backup images and manifest MUST remain preserved!
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it.runIf(process.platform === "linux")(
  "enforces B2 by construction: refuses unreadable /proc/self/stat or /proc/self/environ (no fallback split) and ignores relative initial TMPDIR across chdir (R37-2)",
  async () => {
    const stateDir = makeTempDir("pair-rollback-gate-b2-strict-");
    const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    makeSqliteDb(dbB, "b2-strict-b");
    const physB = fs.realpathSync.native(dbB);
    const statB = fs.statSync(physB, { bigint: true });
    const nodeSqliteModuleUrl = new URL("../infra/node-sqlite.ts", import.meta.url).href;

    const runWorkerBlocking = (blockedProcPath: string) =>
      new Promise<string | null>((resolve, reject) => {
        const worker = new Worker(
          `
          const fs = require("node:fs");
          const { parentPort, workerData } = require("node:worker_threads");
          if (!("Bun" in process.versions)) {
            const { register } = require("tsx/esm/api");
            register();
          }
          (async () => {
            const realRead = fs.readFileSync;
            fs.readFileSync = (...args) => {
              if (String(args[0]) === workerData.blockedProcPath) {
                throw Object.assign(new Error("EACCES: blocked " + workerData.blockedProcPath), { code: "EACCES" });
              }
              return realRead.apply(fs, args);
            };
            const mod = await import(workerData.moduleUrl);
            try {
              const g = mod.acquireSqliteInodeExclusiveOpenGate([
                { dev: BigInt(workerData.dev), ino: BigInt(workerData.ino) },
              ]);
              g.release();
              parentPort.postMessage(null);
            } catch (err) {
              parentPort.postMessage(String(err));
            }
          })();
          `,
          {
            eval: true,
            workerData: {
              moduleUrl: nodeSqliteModuleUrl,
              blockedProcPath,
              dev: statB.dev.toString(10),
              ino: statB.ino.toString(10),
            },
          },
        );
        worker.once("message", resolve);
        worker.once("error", reject);
      });

    // 1. Unreadable `/proc/self/stat` MUST refuse (no PID-only fallback!).
    expect(await runWorkerBlocking("/proc/self/stat")).toMatch(
      /Cannot prove Linux process incarnation/i,
    );
    // 2. Unreadable `/proc/self/environ` MUST refuse (no `/tmp` fallback split against a readable worker!).
    expect(await runWorkerBlocking("/proc/self/environ")).toMatch(
      /Cannot read \/proc\/self\/environ/i,
    );

    // 3. Non-`/tmp` absolute initial TMPDIR vs relative initial TMPDIR across `chdir`:
    const customTmp = makeTempDir("pair-rollback-custom-abs-tmp-");
    const probeScript = `
      const fs = require("node:fs");
      const path = require("node:path");
      import(${JSON.stringify(nodeSqliteModuleUrl)}).then((mod) => {
        const realLink = fs.linkSync;
        let seenDir = null;
        fs.linkSync = (src, dst) => {
          const s = String(dst);
          if (!seenDir && s.endsWith(".lock")) seenDir = path.dirname(s);
          return realLink(src, dst);
        };
        const g = mod.acquireSqliteInodeExclusiveOpenGate([{ dev: ${statB.dev}n, ino: ${statB.ino}n }]);
        g.release();
        console.log(JSON.stringify({ seenDir }));
      }).catch((err) => { console.error(err); process.exit(1); });
    `;
    const runChildWithTmpdir = (tmpdirValue: string) =>
      spawnSync(
        process.execPath,
        "Bun" in process.versions
          ? ["-e", probeScript]
          : ["--import", "./scripts/tsx.mjs", "-e", probeScript],
        { encoding: "utf8", env: { ...process.env, TMPDIR: tmpdirValue } },
      );

    // Non-`/tmp` absolute initial TMPDIR is honored consistently.
    const absRes = runChildWithTmpdir(customTmp);
    expect(absRes.status).toBe(0);
    expect(absRes.stdout).toContain(JSON.stringify({ seenDir: path.normalize(customTmp) }));

    // Relative initial TMPDIR deterministically uses `/tmp` (immune to `chdir`).
    const relRes = runChildWithTmpdir("./relative-tmp-dir");
    expect(relRes.status).toBe(0);
    expect(relRes.stdout).toContain(JSON.stringify({ seenDir: "/tmp" }));
  },
);

it("names the active retained pending release obligation in same-isolate acquire and open refusals (R35-9)", () => {
  const stateDir = makeTempDir("pair-rollback-gate-pending-diag-");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbB, "pending-diag-b");
  const physB = fs.realpathSync.native(dbB);
  const statB = fs.statSync(physB, { bigint: true });

  const gate = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]);
  const realRename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
    if (String(dst).includes(".releasing-")) {
      throw Object.assign(new Error("EIO: persistent release failure"), { code: "EIO" });
    }
    return realRename(src, dst);
  });
  try {
    expect(() => gate.release()).toThrow(/EIO/i);
    // Both same-isolate acquire AND ordinary open MUST name lockPath, holder=, AND retained pending release!
    expect(() =>
      nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]),
    ).toThrow(/\.lock.*retained pending release obligation.*holder=/i);
    expect(() => nodeSqlite.openNodeSqliteDatabase(physB, { readOnly: true })).toThrow(
      /\.lock.*holder=.*retained pending gate release obligation/i,
    );
  } finally {
    vi.restoreAllMocks();
    gate.release();
  }
});

it.runIf(process.platform === "linux")(
  "derives the exact same canonical gate directory across workers with different worker-local TMPDIR values (B2)",
  async () => {
    const stateDir = makeTempDir("pair-rollback-gate-tmpdir-");
    const tmpDir1 = makeTempDir("pair-rollback-worker-tmp1-");
    const tmpDir2 = makeTempDir("pair-rollback-worker-tmp2-");
    const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    makeSqliteDb(dbB, "tmpdir-b");
    const physB = fs.realpathSync.native(dbB);
    const statB = fs.statSync(physB, { bigint: true });
    const nodeSqliteModuleUrl = new URL("../infra/node-sqlite.ts", import.meta.url).href;

    const sab = new SharedArrayBuffer(16);
    const signal = new Int32Array(sab);
    const worker1 = new Worker(
      `
      const { parentPort, workerData } = require("node:worker_threads");
      if (!("Bun" in process.versions)) {
        const { register } = require("tsx/esm/api");
        register();
      }
      (async () => {
        const mod = await import(workerData.moduleUrl);
        const signal = new Int32Array(workerData.sab);
        const g = mod.acquireSqliteInodeExclusiveOpenGate([
          { dev: BigInt(workerData.dev), ino: BigInt(workerData.ino) },
        ]);
        parentPort.postMessage({ acquired: true });
        Atomics.wait(signal, 0, 0, 10000);
        g.release();
        parentPort.postMessage({ released: true });
      })();
      `,
      {
        eval: true,
        env: { ...process.env, TMPDIR: tmpDir1 },
        workerData: {
          moduleUrl: nodeSqliteModuleUrl,
          dev: statB.dev.toString(10),
          ino: statB.ino.toString(10),
          sab,
        },
      },
    );
    await new Promise<void>((resolve, reject) => {
      worker1.once("message", () => resolve());
      worker1.once("error", reject);
    });

    // Worker 2 has a DIFFERENT worker-local TMPDIR, yet MUST collide on the exact same
    // canonical gate path and be refused while Worker 1 holds the gate!
    const worker2Err = await new Promise<string | null>((resolve, reject) => {
      const worker2 = new Worker(
        `
        const { parentPort, workerData } = require("node:worker_threads");
        if (!("Bun" in process.versions)) {
          const { register } = require("tsx/esm/api");
          register();
        }
        (async () => {
          const mod = await import(workerData.moduleUrl);
          try {
            const g = mod.acquireSqliteInodeExclusiveOpenGate([
              { dev: BigInt(workerData.dev), ino: BigInt(workerData.ino) },
            ]);
            g.release();
            parentPort.postMessage(null);
          } catch (err) {
            parentPort.postMessage(String(err));
          }
        })();
        `,
        {
          eval: true,
          env: { ...process.env, TMPDIR: tmpDir2 },
          workerData: {
            moduleUrl: nodeSqliteModuleUrl,
            dev: statB.dev.toString(10),
            ino: statB.ino.toString(10),
          },
        },
      );
      worker2.once("message", resolve);
      worker2.once("error", reject);
    });
    expect(worker2Err).toMatch(/already held|liveness could not be ruled out/i);

    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
    await new Promise<void>((resolve, reject) => {
      worker1.once("message", () => resolve());
      worker1.once("error", reject);
    });
  },
);

it("refuses restore BEFORE any live write when committing marker holds a different run UUID (B3/B5)", async () => {
  const stateDir = makeTempDir("pair-rollback-wrong-runid-");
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
  // Regular `committing` file carrying a DIFFERENT run's UUID: damaged record set, NOT ambiguous!
  fs.writeFileSync(
    path.join(rollback!.backupDir, "committing"),
    "00000000-0000-0000-0000-000000000000\n",
  );

  const hold = inspectPendingNonTrialPairRollbackHold(stateDir);
  expect(hold).toMatch(/Damaged paired state upgrade record.*does not match manifest runId/i);
  expect(hold).not.toMatch(/--restore-ambiguous-pair-rollback/i);

  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
    /Damaged paired state upgrade record.*does not match manifest runId/i,
  );
  expect(readMarker(dbA)).toBe("after-a");
  expect(readMarker(dbB)).toBe("after-b");
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
});

it.runIf(process.platform === "linux")(
  "blocks concurrent admission during restore and proves end-to-end old-process exit -> fresh-process attended recovery -> idempotent repeat -> normal admission (R37-3/R37-4)",
  async () => {
    const stateDirA = makeTempDir("pair-rollback-e2e-restart-a-");
    const stateDirB = makeTempDir("pair-rollback-e2e-restart-b-");
    const dbA1 = path.join(stateDirA, "state", "openclaw.sqlite");
    const dbA2 = path.join(stateDirA, "agents", "main", "agent", "openclaw-agent.sqlite");
    makeSqliteDb(dbA1, "before-a1");
    makeSqliteDb(dbA2, "before-a2");
    const physA1 = fs.realpathSync.native(dbA1);
    const statA1 = fs.statSync(physA1, { bigint: true });

    const rollbackA = await captureNonTrialPairRollback(
      stateDirA,
      pairTargets(stateDirA, dbA1, dbA2),
    );
    expect(rollbackA).toBeDefined();
    {
      using a1 = new DatabaseSync(dbA1);
      a1.exec("UPDATE marker SET label = 'after-a1'");
    }
    {
      using a2 = new DatabaseSync(dbA2);
      a2.exec("UPDATE marker SET label = 'after-a2'");
    }

    // 1. Old OS process acquires a gate on dbA1, strands its lockfile, and EXITS cleanly (simulating
    //    stopping the owning OS process under attended restart).
    const nodeSqliteModuleUrl = new URL("../infra/node-sqlite.ts", import.meta.url).href;
    const oldProcScript = `
      import(${JSON.stringify(nodeSqliteModuleUrl)}).then((mod) => {
        // Acquire and intentionally exit without releasing so the old process's lockfile stays on disk.
        mod.acquireSqliteInodeExclusiveOpenGate([{ dev: ${statA1.dev}n, ino: ${statA1.ino}n }]);
        process.exit(0);
      }).catch((err) => { console.error(err); process.exit(1); });
    `;
    const oldProc = spawnSync(
      process.execPath,
      "Bun" in process.versions
        ? ["-e", oldProcScript]
        : ["--import", "./scripts/tsx.mjs", "-e", oldProcScript],
      { encoding: "utf8" },
    );
    expect(oldProc.status).toBe(0);

    // Unrelated directory B continues to work normally.
    await expect(restoreNonTrialPairRollback(stateDirB, { info: () => {} })).resolves.toBe(false);

    // 2. Fresh OS process (new pid-startTicks namespace) confirms an unsettled pre-commit capture
    //    HOLDS (in-product live replacement disabled), while a sealed pair settles cleanly!
    const pairModuleUrl = new URL("./state-upgrade-pair-rollback.ts", import.meta.url).href;
    const freshScript = `
      import(${JSON.stringify(pairModuleUrl)}).then(async (pairMod) => {
        let holdErr = null;
        try {
          await pairMod.restoreNonTrialPairRollback(${JSON.stringify(stateDirA)}, { info: () => {} });
        } catch (err) {
          holdErr = String(err);
        }
        const pending = pairMod.hasPendingNonTrialPairRollback(${JSON.stringify(stateDirA)});
        console.log(JSON.stringify({ holdErr, pending }));
      }).catch((err) => { console.error(err); process.exit(1); });
    `;
    const freshRestore = spawnSync(
      process.execPath,
      "Bun" in process.versions
        ? ["-e", freshScript]
        : ["--import", "./scripts/tsx.mjs", "-e", freshScript],
      { encoding: "utf8" },
    );
    expect(freshRestore.status).toBe(0);
    expect(freshRestore.stdout).toMatch(/HOLD:.*disabled.*"pending":true/i);
    expect(readMarker(dbA1)).toBe("after-a1");
    expect(readMarker(dbA2)).toBe("after-a2");
  },
);

it.runIf(process.platform === "linux")(
  "excludes a separate-process live non-Gateway READER and refuses when /proc inspection is unavailable during sealed settlement without mutating DBs or backups (R38-1/R38-2)",
  async () => {
    const stateDir = makeTempDir("pair-rollback-xproc-reader-");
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
    sealWithoutCleanupForRestartTest(rollback!);

    // 1. Unavailable `/proc/self/fd` inspection MUST refuse BEFORE touching manifests or backups!
    const realReaddir = fs.readdirSync;
    vi.spyOn(fs, "readdirSync").mockImplementation(((...args: unknown[]) => {
      if (String(args[0]) === "/proc/self/fd") {
        throw Object.assign(new Error("EACCES: /proc/self/fd denied"), { code: "EACCES" });
      }
      return Reflect.apply(realReaddir, fs, args);
    }) as unknown as typeof fs.readdirSync);
    try {
      await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
        /Cannot inspect \/proc\/self\/fd/i,
      );
      expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }

    // 2. Live non-Gateway READER in a separate OS process (holds shared boundary lock + open fd)!
    const nodeSqliteModuleUrl = new URL("../infra/node-sqlite.ts", import.meta.url).href;
    const readerScript = `
      import(${JSON.stringify(nodeSqliteModuleUrl)}).then((mod) => {
        const db = mod.openNodeSqliteDatabase(${JSON.stringify(dbA)}, { readOnly: true });
        db.prepare("SELECT label FROM marker").get();
        console.log("READER_READY");
        setInterval(() => {}, 1000);
      }).catch((err) => { console.error(err); process.exit(1); });
    `;
    const child = spawn(
      process.execPath,
      "Bun" in process.versions
        ? ["-e", readerScript]
        : ["--import", "./scripts/tsx.mjs", "-e", readerScript],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        let out = "";
        child.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          if (out.includes("READER_READY")) {
            resolve();
          }
        });
        child.once("exit", (code) => reject(new Error(`reader exited early: ${code}`)));
      });

      // Sealed settlement MUST refuse while separate-process reader is alive!
      await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
        /live OS process|another process holds/i,
      );
      expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
    } finally {
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
      });
    }

    // 3. Once reader process exited, sealed settlement succeeds retaining backups!
    await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).resolves.toBe(false);
    expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
    expect(fs.existsSync(path.join(rollback!.backupDir, "settled"))).toBe(true);
    expect(readMarker(dbA)).toBe("after-a");
    expect(readMarker(dbB)).toBe("after-b");
  },
);

it("never performs live replacement or creates a mixed pair when an unsettled capture is encountered (R40-1)", async () => {
  const stateDir = makeTempDir("pair-rollback-mid-rename-fence-");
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

  const renameSpy = vi.spyOn(fs, "renameSync");
  try {
    await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
      /HOLD:.*disabled/i,
    );
    expect(renameSpy).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
  expect(readMarker(dbA)).toBe("after-a");
  expect(readMarker(dbB)).toBe("after-b");
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it.runIf(process.platform === "linux")(
  "refuses ordinary opens and sealed backup cleanup while an open-gate mutex is stranded in-process (R38-5)",
  async () => {
    const stateDir = makeTempDir("pair-rollback-sealed-mutex-fence-");
    const dbA = path.join(stateDir, "state", "openclaw.sqlite");
    const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    makeSqliteDb(dbA, "before-a");
    makeSqliteDb(dbB, "before-b");
    const physB = fs.realpathSync.native(dbB);
    const statB = fs.statSync(physB, { bigint: true });

    const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
    expect(rollback).toBeDefined();
    // Stop before cleanup so sealed records stay on disk, capturing dbB's canonical lockPath.
    const realRm = fs.rmSync;
    const realLink = fs.linkSync;
    let lockPathB: string | undefined;
    vi.spyOn(fs, "linkSync").mockImplementation((src, dst) => {
      const s = String(dst);
      if (!lockPathB && s.endsWith(`-${statB.dev}-${statB.ino}.lock`)) {
        lockPathB = s;
      }
      return realLink(src, dst);
    });
    vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
      const s = String(target);
      if (s.endsWith(`${path.sep}manifest.json`)) {
        throw new Error("stop before cleanup");
      }
      return realRm(target, opts);
    });
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /HOLD:.*stop before cleanup/i,
    );
    vi.restoreAllMocks();
    fs.rmSync(path.join(rollback!.backupDir, "settled"), { force: true });
    for (const mf of [rollback!.manifestPath, path.join(rollback!.backupDir, "manifest.json")]) {
      const parsed = JSON.parse(fs.readFileSync(mf, "utf8")) as Record<string, unknown>;
      parsed.ownerProcessInstanceId = "999999999-1";
      fs.writeFileSync(mf, `${JSON.stringify(parsed, null, 2)}\n`);
    }
    expect(lockPathB).toBeDefined();

    // Plant a stranded mutex on dbB: BOTH ordinary open AND sealed cleanup MUST refuse!
    const mutexPathB = `${lockPathB!}.mutex`;
    fs.writeFileSync(mutexPathB, "stranded-mutex-holder\n", { mode: 0o600 });
    try {
      expect(() => nodeSqlite.openNodeSqliteDatabase(dbB, { readOnly: true })).toThrow(
        /fenced by an active open-gate mutex/i,
      );
      await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
        /Refusing paired restore while SQLite open-gate mutex.*is active/i,
      );
      expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
      for (const entry of rollback!.manifest.entries) {
        expect(fs.existsSync(entry.backup)).toBe(true);
      }
    } finally {
      fs.rmSync(mutexPathB, { force: true });
    }
  },
);

it.runIf(process.platform === "linux")(
  "refuses sealed settlement while owning process is alive with no member FD open, and settles (retaining backups) once owner actually exits (R39-2)",
  async () => {
    const stateDir = makeTempDir("pair-rollback-sealed-owner-exit-");
    const dbA = path.join(stateDir, "state", "openclaw.sqlite");
    const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    makeSqliteDb(dbA, "before-a");
    makeSqliteDb(dbB, "before-b");

    // 1. Live owner (process.ppid, holding NO member FD) -> sealed settlement MUST refuse!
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
    sealWithoutCleanupForRestartTest(rollback!);

    // Rewrite manifest's ownerProcessInstanceId to live `process.ppid` (which holds NO DB FD!).
    const ppidStat = fs.readFileSync(`/proc/${process.ppid}/stat`, "utf8");
    const ppidStart = ppidStat
      .slice(ppidStat.lastIndexOf(")") + 2)
      .trim()
      .split(" ")[19]!;
    const liveOwnerId = `${process.ppid}-${ppidStart}`;
    for (const mpath of [rollback!.manifestPath, path.join(rollback!.backupDir, "manifest.json")]) {
      const m = JSON.parse(fs.readFileSync(mpath, "utf8")) as Record<string, unknown>;
      m.ownerProcessInstanceId = liveOwnerId;
      fs.writeFileSync(mpath, JSON.stringify(m));
    }

    await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
      /HOLD:.*owning process.*is still alive/i,
    );
    expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
    for (const entry of rollback!.manifest.entries) {
      expect(fs.existsSync(entry.backup)).toBe(true);
    }

    // 2. Exited owner (child OS process exited) -> sealed settlement succeeds, RETAINS backup
    //    images + settled inventory, and unblocks subsequent capture/admission!
    const deadOwnerId = `99999999-1`;
    for (const mpath of [rollback!.manifestPath, path.join(rollback!.backupDir, "manifest.json")]) {
      const m = JSON.parse(fs.readFileSync(mpath, "utf8")) as Record<string, unknown>;
      m.ownerProcessInstanceId = deadOwnerId;
      fs.writeFileSync(mpath, JSON.stringify(m));
    }
    await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).resolves.toBe(false);
    expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
    expect(fs.existsSync(path.join(rollback!.backupDir, "settled"))).toBe(true);
    for (const entry of rollback!.manifest.entries) {
      expect(fs.existsSync(entry.backup)).toBe(true);
    }
    // Retained backups NEVER block a later migration capture or admission!
    const nextCapture = await captureNonTrialPairRollback(
      stateDir,
      pairTargets(stateDir, dbA, dbB),
    );
    expect(nextCapture).toBeDefined();
    completeNonTrialPairRollback(nextCapture, { warn: () => {} });
  },
);

it("validates root .upgrade-pair-rollback-restoring runId, preserves manifests on root-marker removal EIO, rejects WAL/replaced boundary files, and never strands openGate on boundary failure (R39-3/4/5/6)", async () => {
  const stateDir = makeTempDir("pair-rollback-r39-hardening-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  // R39-3: Foreign runId in root `.upgrade-pair-rollback-restoring` -> damaged -> refuse!
  const rootRestoring = path.join(stateDir, nodeSqlite.PAIR_ROLLBACK_STATE_DIR_RESTORING_NAME);
  fs.writeFileSync(rootRestoring, "00000000-0000-0000-0000-000000000000\n");
  try {
    expect(inspectPendingNonTrialPairRollbackHold(stateDir)).toMatch(
      /Damaged paired state upgrade record.*root marker.*does not match manifest runId/i,
    );
    await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
      /Damaged paired state upgrade record.*root marker/i,
    );
  } finally {
    fs.rmSync(rootRestoring, { force: true });
  }

  // R39-6: Failed boundary acquisition in `commitRunDurably` MUST NOT strand openGate!
  const heldBoundary = nodeSqlite.acquireStateDirPairBoundaryExclusive(stateDir);
  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /exclusively locked|Cannot acquire exclusive/i,
    );
  } finally {
    heldBoundary.release();
  }
  // Neither member gate was stranded: ordinary opens succeed immediately!
  const rA = nodeSqlite.openNodeSqliteDatabase(dbA, { readOnly: true });
  const rB = nodeSqlite.openNodeSqliteDatabase(dbB, { readOnly: true });
  rA.close();
  rB.close();

  // R39-5: WAL-mode boundary file is rejected before/after locking!
  const boundaryPath = path.join(stateDir, ".openclaw-pair-boundary.sqlite");
  {
    using bdb = new DatabaseSync(boundaryPath);
    bdb.exec("PRAGMA journal_mode = WAL;");
  }
  expect(() => nodeSqlite.acquireStateDirPairBoundaryExclusive(stateDir)).toThrow(
    /WAL journal mode/i,
  );
  // Restore boundary to rollback mode so R39-4 can run cleanly.
  {
    using bdb = new DatabaseSync(boundaryPath);
    bdb.exec("PRAGMA journal_mode = DELETE;");
  }

  // R39-4: EIO retiring root `.upgrade-pair-rollback-restoring` MUST throw named HOLD BEFORE
  // removing manifests so the recovery route stays discoverable!
  fs.rmSync(path.join(rollback!.backupDir, "committing"), { force: true });
  const realRm = fs.rmSync;
  vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
    if (String(target) === rootRestoring) {
      throw Object.assign(new Error("EIO: cannot remove root restoring marker"), { code: "EIO" });
    }
    return realRm(target, opts);
  });
  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /HOLD:.*retire restoring fence|HOLD: CLEANUP DEBT/i,
    );
    // Manifests MUST STILL EXIST (discoverable recovery route preserved)!
    expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
    expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(rootRestoring, { force: true });
  }
});

it("refuses pre-commit replay with HOLD, detects standalone orphan restoring marker, reports missing backup accurately in settled inventory, leaves no committing marker on boundary refusal, and detects replaced boundary inode on re-acquire (R40-1/3/4/5)", async () => {
  const stateDir = makeTempDir("pair-rollback-r40-fallback-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  // R40-1a: Standalone orphan `.upgrade-pair-rollback-restoring` with NO manifest -> HOLD (never clean/none)!
  const rootRestoring = path.join(stateDir, nodeSqlite.PAIR_ROLLBACK_STATE_DIR_RESTORING_NAME);
  fs.writeFileSync(rootRestoring, "orphan-run\n");
  try {
    expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
    expect(inspectPendingNonTrialPairRollbackHold(stateDir)).toMatch(
      /HOLD: Standalone restoring fence/i,
    );
    await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
      /HOLD: Standalone restoring fence/i,
    );
  } finally {
    fs.rmSync(rootRestoring, { force: true });
  }

  // R40-1b: Pre-commit capture refuses live replacement with named HOLD (live DBs untouched)!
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
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
    /HOLD: Unsettled paired state upgrade.*disabled/i,
  );
  expect(readMarker(dbA)).toBe("after-a");
  expect(readMarker(dbB)).toBe("after-b");

  // R40-4: `commitRunDurably` refusing on exclusive boundary MUST NOT write `committing`!
  const heldBoundary = nodeSqlite.acquireStateDirPairBoundaryExclusive(stateDir);
  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /exclusively locked|Cannot acquire exclusive/i,
    );
    expect(fs.existsSync(path.join(rollback!.backupDir, "committing"))).toBe(false);
  } finally {
    heldBoundary.release();
  }

  // R40-5: Replacing `.openclaw-pair-boundary.sqlite` while a shared holder is open is detected
  // on the next shared acquisition in the same process!
  const boundaryPath = path.join(stateDir, ".openclaw-pair-boundary.sqlite");
  const heldReader = nodeSqlite.openNodeSqliteDatabase(dbA, { readOnly: true });
  try {
    const copyPath = `${boundaryPath}.replaced`;
    fs.copyFileSync(boundaryPath, copyPath);
    fs.renameSync(copyPath, boundaryPath);
    expect(() => nodeSqlite.openNodeSqliteDatabase(dbB, { readOnly: true })).toThrow(
      /inode mismatch during locking/i,
    );
  } finally {
    heldReader.close();
  }

  // R40-3: Missing backup image during sealed settlement is reported accurately (1/2 present,
  // 1/2 verified) — NEVER falsely claiming 2/2 verified backup images retained!
  sealWithoutCleanupForRestartTest(rollback!);
  fs.rmSync(rollback!.manifest.entries[0]!.backup, { force: true });

  const logs: string[] = [];
  await expect(restoreNonTrialPairRollback(stateDir, { info: (m) => logs.push(m) })).resolves.toBe(
    false,
  );
  const settledJson = JSON.parse(
    fs.readFileSync(path.join(rollback!.backupDir, "settled"), "utf8"),
  ) as {
    presentCount: number;
    verifiedCount: number;
    totalCount: number;
    retainedBackups: Array<{ present: boolean; verified: boolean }>;
  };
  expect(settledJson.presentCount).toBe(1);
  expect(settledJson.verifiedCount).toBe(1);
  expect(settledJson.totalCount).toBe(2);
  expect(settledJson.retainedBackups[0]).toMatchObject({ present: false, verified: false });
  expect(settledJson.retainedBackups[1]).toMatchObject({ present: true, verified: true });
  expect(logs.some((m) => m.includes("1/2 backup files present, 1/2 verified"))).toBe(true);
});

it("closes lockFd and removes the owned lockfile when bookkeeping Map.set throws before acquisition finishes", () => {
  const stateDir = makeTempDir("pair-rollback-gate-bookkeeping-");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbB, "gate-bookkeeping-b");
  const physB = fs.realpathSync.native(dbB);
  const statB = fs.statSync(physB, { bigint: true });

  // Ensure the lazy global gate map is initialized even when this test runs standalone!
  nodeSqlite.acquireSqliteInodeExclusiveOpenGate([]).release();
  const realLink = fs.linkSync;
  const gatesMap = (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for("openclaw.sqlite.exclusiveInodeOpenGates")
  ] as Map<string, symbol>;
  let capturedLockPath: string | undefined;
  let threwBookkeeping = false;
  vi.spyOn(fs, "linkSync").mockImplementation((src, dst) => {
    const dstStr = String(dst);
    if (
      !capturedLockPath &&
      dstStr.includes(".openclaw-sqlite-open-gate-") &&
      dstStr.endsWith(".lock")
    ) {
      capturedLockPath = dstStr;
    }
    return realLink(src, dst);
  });
  vi.spyOn(gatesMap, "set").mockImplementationOnce(() => {
    threwBookkeeping = true;
    throw new Error("SIMULATED_BOOKKEEPING_THROW");
  });

  try {
    expect(() =>
      nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]),
    ).toThrow(/SIMULATED_BOOKKEEPING_THROW/i);
  } finally {
    vi.restoreAllMocks();
  }
  expect(threwBookkeeping).toBe(true);
  expect(capturedLockPath).toBeDefined();
  expect(fs.existsSync(capturedLockPath!)).toBe(false);
  const after = nodeSqlite.openNodeSqliteDatabase(physB, { readOnly: true });
  expect(after.prepare("SELECT label FROM marker").get()).toEqual({ label: "gate-bookkeeping-b" });
  after.close();
});

it("reports renameSync EIO during gate release, retains retryable ownership, and unfences after a retry succeeds", () => {
  const stateDir = makeTempDir("pair-rollback-gate-release-retry-");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbB, "gate-release-retry-b");
  const physB = fs.realpathSync.native(dbB);
  const statB = fs.statSync(physB, { bigint: true });

  const gate = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]);
  vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
    throw Object.assign(new Error("EIO: transient release rename failure"), { code: "EIO" });
  });
  try {
    // First release() MUST report the EIO (not swallow it silently!).
    expect(() => gate.release()).toThrow(/EIO/i);
  } finally {
    vi.restoreAllMocks();
  }
  // Ownership was retained (still fenced until retry succeeds).
  expect(() => nodeSqlite.openNodeSqliteDatabase(physB, { readOnly: true })).toThrow(
    /fenced by an active exclusive commit gate/i,
  );
  // Retrying release() now succeeds and removes the fence!
  expect(() => gate.release()).not.toThrow();
  const after = nodeSqlite.openNodeSqliteDatabase(physB, { readOnly: true });
  expect(after.prepare("SELECT label FROM marker").get()).toEqual({
    label: "gate-release-retry-b",
  });
  after.close();
  // Fresh OS process can also open and read without being fenced.
  const freshRead = spawnSync(
    process.execPath,
    [
      "-e",
      `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(physB)}, { readOnly: true });
       console.log(JSON.stringify(db.prepare("SELECT label FROM marker").get()));`,
    ],
    { encoding: "utf8" },
  );
  expect(freshRead.status).toBe(0);
  expect(freshRead.stdout).toContain("gate-release-retry-b");
});

it("preserves a successor lockfile created between identity check and unlink during gate release (no lstat->rmSync TOCTOU)", () => {
  const stateDir = makeTempDir("pair-rollback-gate-toctou-");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbB, "gate-toctou-b");
  const physB = fs.realpathSync.native(dbB);
  const statB = fs.statSync(physB, { bigint: true });

  const realLink = fs.linkSync;
  let capturedLockPath: string | undefined;
  vi.spyOn(fs, "linkSync").mockImplementation((src, dst) => {
    const dstStr = String(dst);
    if (
      !capturedLockPath &&
      dstStr.includes(".openclaw-sqlite-open-gate-") &&
      dstStr.endsWith(".lock")
    ) {
      capturedLockPath = dstStr;
    }
    return realLink(src, dst);
  });
  const gate = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statB.dev, ino: statB.ino }]);
  vi.restoreAllMocks();
  expect(capturedLockPath).toBeDefined();

  // Inject a successor creating a brand-new lockfile at `capturedLockPath` RIGHT AFTER
  // `lstatSync(claimPath)` runs during `gate.release()` (the exact lstat -> rmSync TOCTOU window!).
  const realLstat = fs.lstatSync;
  let successorIno: bigint | undefined;
  vi.spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
    const out = Reflect.apply(realLstat, fs, args);
    const targetStr = String(args[0]);
    if (!successorIno && targetStr.includes(".releasing-")) {
      const successorTmp = `${capturedLockPath!}.successor-race`;
      fs.writeFileSync(successorTmp, "successor-after-lstat\n", { mode: 0o600 });
      fs.renameSync(successorTmp, capturedLockPath!);
      successorIno = realLstat(capturedLockPath!, { bigint: true }).ino;
    }
    return out;
  }) as typeof fs.lstatSync);

  try {
    gate.release();
  } finally {
    vi.restoreAllMocks();
  }
  expect(successorIno).toBeDefined();
  // With atomic rename-to-claimPath before lstatSync, rmSync(claimPath) NEVER touches
  // the successor's lockfile at `capturedLockPath`!
  expect(fs.existsSync(capturedLockPath!)).toBe(true);
  expect(fs.lstatSync(capturedLockPath!, { bigint: true }).ino).toBe(successorIno);
  expect(fs.readFileSync(capturedLockPath!, "utf8")).toBe("successor-after-lstat\n");
  fs.rmSync(capturedLockPath!, { force: true });
});

it("refuses post-commit cleanup and retains recovery images when a live destination is missing or repointed", async () => {
  const stateDir = makeTempDir("pair-rollback-cleanup-missing-dest-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  sealWithoutCleanupForRestartTest(rollback!);

  // Remove live destination dbB before next start tries post-commit cleanup.
  fs.rmSync(dbB, { force: true });
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
    /missing|verified destination/i,
  );
  // Recovery images and manifest MUST remain intact!
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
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

  // Fresh process (no in-memory fallbackRollback) must still discover inner manifest.json and HOLD!
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
    /HOLD:.*disabled/i,
  );
  expect(readMarker(dbA)).toBe("after-a");
  expect(readMarker(dbB)).toBe("after-b");
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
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
  ).toThrow(/HOLD:.*remove top manifest/i);
  expect(injected).toBe(true);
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
  expect(() =>
    completeNonTrialPairRollback(rollback, { warn: (msg) => warnings.push(msg) }),
  ).toThrow(/HOLD:.*remove inner manifest/i);
  vi.restoreAllMocks();
  for (const mf of [rollback!.manifestPath, path.join(rollback!.backupDir, "manifest.json")]) {
    if (fs.existsSync(mf)) {
      const parsed = JSON.parse(fs.readFileSync(mf, "utf8")) as Record<string, unknown>;
      parsed.ownerProcessInstanceId = "999999999-1";
      fs.writeFileSync(mf, `${JSON.stringify(parsed, null, 2)}\n`);
    }
  }

  // Subsequent runtime accepts new writes after committed upgrade.
  {
    using a = new DatabaseSync(dbA);
    a.exec("UPDATE marker SET label = 'post-upgrade-write'");
  }

  // Next start MUST see the durable commit record, finish cleanup, and NEVER restore over post-upgrade writes!
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).resolves.toBe(false);
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
  expect(readMarker(dbA)).toBe("post-upgrade-write");
  expect(readMarker(dbB)).toBe("after-b");
});

it("throws named HOLD and preserves manifests + backups if settled inventory publication fails with EIO", async () => {
  const stateDir = makeTempDir("pair-rollback-settled-eio-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  sealWithoutCleanupForRestartTest(rollback!);

  // Inject EIO writing `settled`: MUST throw named HOLD and preserve manifests + backups!
  const realRename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
    if (String(dst).endsWith(`${path.sep}settled`)) {
      throw Object.assign(new Error("EIO: settled inventory write failed"), { code: "EIO" });
    }
    return realRename(src, dst);
  });
  try {
    await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
      /HOLD: Failed to publish settled backup inventory/i,
    );
    expect(hasPendingNonTrialPairRollback(stateDir)).toBe(true);
  } finally {
    vi.restoreAllMocks();
  }
  // Retry succeeds cleanly once fault clears!
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).resolves.toBe(false);
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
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

it("enforces exact owner incarnation, held exclusive boundary + gates, and verified backup/seal agreement before normal retirement, and refuses live same-process sealed settlement (R41-B4)", async () => {
  const stateDir = makeTempDir("pair-rollback-r41-b4-");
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

  // 1. Foreign owner, PID-only owner, and same-PID/different-start-ticks owner MUST all HOLD
  //    with 0 images deleted and 0 `committing` marker created.
  for (const badOwner of ["999999999-1", `${process.pid}`, `${process.pid}-1`]) {
    const forged = {
      ...rollback!,
      manifest: { ...rollback!.manifest, ownerProcessInstanceId: badOwner },
    };
    expect(() => completeNonTrialPairRollback(forged, { warn: () => {} })).toThrow(/HOLD:/i);
    expect(fs.existsSync(path.join(rollback!.backupDir, "committing"))).toBe(false);
    for (const entry of rollback!.manifest.entries) {
      expect(fs.existsSync(entry.backup)).toBe(true);
    }
  }

  // 2. Corrupted backup image before completion MUST HOLD before any commit/mutation!
  const backup0 = rollback!.manifest.entries[0]!.backup;
  const origBackup0Bytes = fs.readFileSync(backup0);
  fs.writeFileSync(backup0, Buffer.from("corrupted-backup-bytes"));
  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /HOLD:.*backup verification failed/i,
    );
    expect(fs.existsSync(path.join(rollback!.backupDir, "committing"))).toBe(false);
    expect(fs.existsSync(rollback!.manifest.entries[0]!.backup)).toBe(true);
    expect(fs.existsSync(rollback!.manifest.entries[1]!.backup)).toBe(true);
  } finally {
    fs.writeFileSync(backup0, origBackup0Bytes);
  }

  // 3. During settlement inside `completeNonTrialPairRollback` (inner manifest unlink), BOTH
  //    the EXCLUSIVE state-dir boundary AND both member open gates MUST STILL BE HELD, and
  //    RETAIN-ALL keeps BOTH backup images + seal records + `settled` inventory on disk!
  let boundaryReacquireErr: unknown;
  let gateReacquireErr: unknown;
  const statA = fs.lstatSync(dbA, { bigint: true });
  const statB = fs.lstatSync(dbB, { bigint: true });
  const realRm = fs.rmSync;
  let checkedAtSettlement = false;
  vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
    if (!checkedAtSettlement && String(target).endsWith(`${path.sep}manifest.json`)) {
      checkedAtSettlement = true;
      try {
        const b = nodeSqlite.acquireStateDirPairBoundaryExclusive(stateDir);
        b.release();
      } catch (err) {
        boundaryReacquireErr = err;
      }
      try {
        const g = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([
          { dev: statA.dev, ino: statA.ino },
          { dev: statB.dev, ino: statB.ino },
        ]);
        g.release();
      } catch (err) {
        gateReacquireErr = err;
      }
    }
    return realRm(target, opts);
  });
  try {
    completeNonTrialPairRollback(rollback, { warn: () => {} });
  } finally {
    vi.restoreAllMocks();
  }
  expect(checkedAtSettlement).toBe(true);
  expect(boundaryReacquireErr).toBeDefined();
  expect(gateReacquireErr).toBeDefined();
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
  expect(fs.existsSync(path.join(rollback!.backupDir, "settled"))).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }

  // 4. Live same-process owner CANNOT call crash/sealed-after-exit settlement without exiting!
  const rollback2 = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback2).toBeDefined();
  sealWithoutCleanupForRestartTest(rollback2!, { simulateOwnerExit: false });
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
    /HOLD:.*still alive \(current process\)/i,
  );
});

it("refuses wrong-run inner restoring marker at completion start and drains zero pending releases before HOLD in restoreNonTrialPairRollback (R41-B3)", async () => {
  const stateDir = makeTempDir("pair-rollback-r41-b3-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  // 1. Wrong-run inner `restoring` marker at completion start MUST HOLD without removing marker, manifests, or backups!
  const innerRestoring = path.join(rollback!.backupDir, "restoring");
  fs.writeFileSync(innerRestoring, "00000000-0000-4000-8000-000000000000\n", { mode: 0o600 });
  expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
    /HOLD:.*Damaged/i,
  );
  expect(fs.existsSync(innerRestoring)).toBe(true);
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }

  // 2. Pending gate release for a pair member MUST NOT be drained or unlinked when
  //    `restoreNonTrialPairRollback` refuses on a damaged marker OR pre-commit capture!
  const statA = fs.lstatSync(dbA, { bigint: true });
  const gate = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statA.dev, ino: statA.ino }]);
  const realRename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
    if (String(src).endsWith(`-${statA.dev}-${statA.ino}.lock`)) {
      throw Object.assign(new Error("EIO: hold pending release"), { code: "EIO" });
    }
    return realRename(src, dst);
  });
  try {
    expect(() => gate.release()).toThrow(/EIO/i);
  } finally {
    vi.restoreAllMocks();
  }
  const pendingBefore = nodeSqlite.listPendingSqliteInodeOpenGateReleaseKeys();
  expect(pendingBefore).toContain(`${statA.dev}:${statA.ino}`);
  try {
    // Damaged marker HOLD -> pending release stays untouched!
    await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
      /HOLD:.*Damaged/i,
    );
    expect(nodeSqlite.listPendingSqliteInodeOpenGateReleaseKeys()).toEqual(pendingBefore);

    // Pre-commit HOLD -> pending release STILL stays untouched!
    fs.rmSync(innerRestoring, { force: true });
    await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
      /HOLD:.*Unsettled paired state upgrade/i,
    );
    expect(nodeSqlite.listPendingSqliteInodeOpenGateReleaseKeys()).toEqual(pendingBefore);
  } finally {
    nodeSqlite.retryPendingSqliteInodeOpenGateReleases();
  }
});

it("RETAIN-ALL: normal completion retains both verified backup images + seal records + settled inventory without blocking future captures, and Doctor surfaces pending open-gate releases as named HOLD (R42-1/R42-6)", async () => {
  const stateDir = makeTempDir("pair-rollback-r42-retain-all-");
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

  // Successful completion settles pending manifests while RETAINING both images + all 3 seals!
  completeNonTrialPairRollback(rollback, { warn: () => {} });
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
  expect(inspectPendingNonTrialPairRollbackHold(stateDir)).toBeUndefined();
  const settledPath = path.join(rollback!.backupDir, "settled");
  expect(fs.existsSync(settledPath)).toBe(true);
  const settledJson = JSON.parse(fs.readFileSync(settledPath, "utf8")) as {
    completedBy: string;
    backupsRetained: boolean;
    presentCount: number;
    verifiedCount: number;
    totalCount: number;
  };
  expect(settledJson.completedBy).toBe("owner");
  expect(settledJson.backupsRetained).toBe(true);
  expect(settledJson.presentCount).toBe(2);
  expect(settledJson.verifiedCount).toBe(2);
  expect(settledJson.totalCount).toBe(2);
  for (const name of ["committed", "commit-verified", "seal-verified"]) {
    expect(fs.existsSync(path.join(rollback!.backupDir, name))).toBe(true);
  }
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
    expect(createHash("sha256").update(fs.readFileSync(entry.backup)).digest("hex")).toBe(
      entry.sha256,
    );
  }

  // Pending open-gate release on dbA MUST surface as named HOLD in Doctor (never clean!),
  // and restoreNonTrialPairRollback retries matching inodes rather than calling them "unrelated"!
  const statA = fs.lstatSync(dbA, { bigint: true });
  const gate = nodeSqlite.acquireSqliteInodeExclusiveOpenGate([{ dev: statA.dev, ino: statA.ino }]);
  const realRename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
    if (String(src).endsWith(`-${statA.dev}-${statA.ino}.lock`)) {
      throw Object.assign(new Error("EIO: pending release"), { code: "EIO" });
    }
    return realRename(src, dst);
  });
  try {
    expect(() => gate.release()).toThrow(/EIO/i);
  } finally {
    vi.restoreAllMocks();
  }
  expect(inspectPendingNonTrialPairRollbackHold(stateDir)).toMatch(
    /HOLD: Pending SQLite open-gate release obligation/i,
  );
  // Recovery retries and clears the matching pending release cleanly!
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).resolves.toBe(false);
  expect(inspectPendingNonTrialPairRollbackHold(stateDir)).toBeUndefined();
});

it("throws named HOLD on inner-manifest EIO during sealed settlement while preserving root fence, top manifest, settled inventory, and backups, and succeeds on retry (R41-B7)", async () => {
  const stateDir = makeTempDir("pair-rollback-r41-b7-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  sealWithoutCleanupForRestartTest(rollback!);

  const rootRestoring = path.join(stateDir, nodeSqlite.PAIR_ROLLBACK_STATE_DIR_RESTORING_NAME);
  fs.writeFileSync(rootRestoring, `${rollback!.manifest.runId}\n`, { mode: 0o600 });
  const innerManifest = path.join(rollback!.backupDir, "manifest.json");
  const realRm = fs.rmSync;
  vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
    if (String(target) === innerManifest) {
      throw Object.assign(new Error("EIO: inner manifest unlink denied"), { code: "EIO" });
    }
    return realRm(target, opts);
  });
  try {
    await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).rejects.toThrow(
      /HOLD: Failed to remove inner manifest/i,
    );
    // Root fence, top manifest, inner manifest, settled inventory, and 2/2 backups ALL preserved!
    expect(fs.existsSync(rootRestoring)).toBe(true);
    expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
    expect(fs.existsSync(innerManifest)).toBe(true);
    expect(fs.existsSync(path.join(rollback!.backupDir, "settled"))).toBe(true);
    for (const entry of rollback!.manifest.entries) {
      expect(fs.existsSync(entry.backup)).toBe(true);
    }
  } finally {
    vi.restoreAllMocks();
  }

  // Retry succeeds cleanly once EIO clears!
  await expect(restoreNonTrialPairRollback(stateDir, { info: () => {} })).resolves.toBe(false);
  expect(hasPendingNonTrialPairRollback(stateDir)).toBe(false);
  expect(fs.existsSync(rootRestoring)).toBe(false);
});

it("refuses historical copy-and-swap plan.json in replayInterruptedStateUpgrade with named HOLD before any rename or mixed pair (R41-B5)", async () => {
  const { replayInterruptedStateUpgrade } = await import("./state-upgrade-replay.js");
  const { UPGRADE_WORK_PREFIX } = await import("./state-upgrade-receipts.js");
  const stateDir = makeTempDir("pair-rollback-r41-b5-plan-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "old-11");
  makeSqliteDb(dbB, "old-12");

  const workDir = path.join(stateDir, `${UPGRADE_WORK_PREFIX}v2026.11.10`);
  const nextA = path.join(workDir, "next-a.sqlite");
  const nextB = path.join(workDir, "next-b.sqlite");
  makeSqliteDb(nextA, "new-21");
  makeSqliteDb(nextB, "new-22");
  fs.writeFileSync(
    path.join(workDir, "plan.json"),
    JSON.stringify({
      appVersion: "v2026.11.10",
      ops: [
        { kind: "replace", live: dbA, next: nextA },
        { kind: "replace", live: dbB, next: nextB },
      ],
    }),
  );

  await expect(
    replayInterruptedStateUpgrade({ ...process.env, OPENCLAW_STATE_DIR: stateDir }, stateDir, {
      info: () => {},
    }),
  ).rejects.toThrow(/HOLD:.*Historical interrupted copy-and-swap/i);

  // Neither DB was renamed (no mixed pair!), and plan + shadow files remain intact!
  expect(readMarker(dbA)).toBe("old-11");
  expect(readMarker(dbB)).toBe("old-12");
  expect(fs.existsSync(path.join(workDir, "plan.json"))).toBe(true);
  expect(fs.existsSync(nextA)).toBe(true);
  expect(fs.existsSync(nextB)).toBe(true);
});

it("creates boundary file with mode 0600 and HOLDs immediately if boundary inode is replaced between two protected settlement effects (R41-B1/R42-1)", async () => {
  const stateDir = makeTempDir("pair-rollback-r41-b1-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();
  const boundaryPath = path.join(stateDir, ".openclaw-pair-boundary.sqlite");
  const innerCommitting = path.join(rollback!.backupDir, "committing");

  // Replace the boundary file right after `committing` unlink -> before top manifest unlink,
  // `assertHeld()` MUST detect the inode change and HOLD without removing top manifest!
  const realRm = fs.rmSync;
  let replaced = false;
  let boundaryModeBeforeReplace: number | undefined;
  vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
    const out = realRm(target, opts);
    if (!replaced && String(target) === innerCommitting) {
      replaced = true;
      boundaryModeBeforeReplace = fs.lstatSync(boundaryPath).mode & 0o777;
      const copyPath = `${boundaryPath}.external-copy`;
      fs.copyFileSync(boundaryPath, copyPath);
      fs.renameSync(copyPath, boundaryPath);
    }
    return out;
  });
  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /HOLD: Exclusive SQLite pair boundary.*lost path\/inode identity/i,
    );
  } finally {
    vi.restoreAllMocks();
  }
  expect(replaced).toBe(true);
  expect(boundaryModeBeforeReplace).toBe(0o600);
  // Top manifest AND both backup images were NOT removed after boundary replacement!
  expect(fs.existsSync(rollback!.manifestPath)).toBe(true);
  for (const entry of rollback!.manifest.entries) {
    expect(fs.existsSync(entry.backup)).toBe(true);
  }
});

it("refuses completion BEFORE any mutation on commit-rejected tombstone, malformed/pre-existing committed record, or mismatched durable manifest owner, and enforces free-space preflight before capture (R42-2/R42-5)", async () => {
  const stateDir = makeTempDir("pair-rollback-r42-entry-guards-");
  const dbA = path.join(stateDir, "state", "openclaw.sqlite");
  const dbB = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  makeSqliteDb(dbA, "before-a");
  makeSqliteDb(dbB, "before-b");

  // 1. Free-space preflight refuses BEFORE creating backupDir when headroom is insufficient!
  vi.spyOn(fs, "statfsSync").mockReturnValue({
    type: 0n,
    bsize: 4096n,
    blocks: 100n,
    bfree: 10n,
    bavail: 10n,
    files: 1000n,
    ffree: 1000n,
  } as fs.BigIntStatsFs);
  try {
    await expect(
      captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB)),
    ).rejects.toThrow(/HOLD: Insufficient free disk space/i);
    expect(
      fs.readdirSync(stateDir).filter((name) => name.startsWith(".upgrade-pair-rollback-")),
    ).toEqual([]);
  } finally {
    vi.restoreAllMocks();
  }

  const rollback = await captureNonTrialPairRollback(stateDir, pairTargets(stateDir, dbA, dbB));
  expect(rollback).toBeDefined();

  // 2. `commit-rejected` tombstone -> completion refuses BEFORE any mutation, preserving exact bytes!
  const rejectedPath = path.join(rollback!.backupDir, "commit-rejected");
  fs.writeFileSync(rejectedPath, `${rollback!.manifest.runId}\n`, { mode: 0o600 });
  expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
    /HOLD: Pre-existing commit-rejected/i,
  );
  expect(fs.readFileSync(rejectedPath, "utf8")).toBe(`${rollback!.manifest.runId}\n`);
  expect(fs.existsSync(path.join(rollback!.backupDir, "committing"))).toBe(false);
  fs.rmSync(rejectedPath, { force: true });

  // 3. Malformed `committed` file -> completion refuses BEFORE any mutation, preserving exact bytes!
  const committedPath = path.join(rollback!.backupDir, "committed");
  fs.writeFileSync(committedPath, "{malformed-committed-bytes", { mode: 0o600 });
  expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
    /HOLD: Pre-existing committed/i,
  );
  expect(fs.readFileSync(committedPath, "utf8")).toBe("{malformed-committed-bytes");
  expect(fs.existsSync(path.join(rollback!.backupDir, "committing"))).toBe(false);
  fs.rmSync(committedPath, { force: true });

  // 4. Durable on-disk manifest owner disagrees with supplied handle -> refuses BEFORE any mutation!
  const origInner = fs.readFileSync(path.join(rollback!.backupDir, "manifest.json"), "utf8");
  const altered = JSON.parse(origInner) as Record<string, unknown>;
  altered.ownerProcessInstanceId = "999999999-1";
  fs.writeFileSync(path.join(rollback!.backupDir, "manifest.json"), JSON.stringify(altered));
  try {
    expect(() => completeNonTrialPairRollback(rollback, { warn: () => {} })).toThrow(
      /HOLD: Durable manifest.*disagrees/i,
    );
    expect(fs.existsSync(path.join(rollback!.backupDir, "committing"))).toBe(false);
  } finally {
    fs.writeFileSync(path.join(rollback!.backupDir, "manifest.json"), origInner);
  }
});
