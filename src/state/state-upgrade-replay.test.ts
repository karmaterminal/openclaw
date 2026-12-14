import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as processRole from "../infra/database-engine/admission-scope.js";
import { withLiveStateReads } from "./artifact-preserving-state-reads.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-schema-versions.js";
import { closeOpenClawStateDatabaseAsync } from "./openclaw-state-db-cache.js";
import { getOpenClawStatePredecessorSchema } from "./openclaw-state-schema-runtime.js";
import { APPLIED_UPGRADE_PREFIX, UPGRADE_WORK_PREFIX } from "./state-upgrade-receipts.js";
import { replayInterruptedStateUpgrade } from "./state-upgrade-replay.js";
import { upgradeStateOnGatewayStart } from "./state-upgrade-startup.js";

const dirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    vi.restoreAllMocks();
    cleanup();
  }),
);

it("replays a shipped plan replacing SQLite, adding a sidecar, and removing an obsolete file", async () => {
  const stateDir = dirs.make("state-upgrade-replay-historical-");
  const env = {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
  };
  const appVersion = "2026.11.10";
  const workDir = path.join(stateDir, `${UPGRADE_WORK_PREFIX}${appVersion}-123-456`);
  const shadow = path.join(workDir, "state");
  const live = path.join(stateDir, "state", "openclaw.sqlite");
  const next = path.join(shadow, "state", "openclaw.sqlite");
  const sidecar = path.join(stateDir, "upgrade-summary.json");
  const nextSidecar = path.join(shadow, "upgrade-summary.json");
  const removed = path.join(stateDir, "obsolete.txt");
  fs.mkdirSync(path.dirname(live), { recursive: true });
  fs.mkdirSync(path.dirname(next), { recursive: true });
  {
    using original = new DatabaseSync(live);
    original.exec("CREATE TABLE markers (value TEXT); INSERT INTO markers VALUES ('original');");
    using staged = new DatabaseSync(next);
    staged.exec("CREATE TABLE markers (value TEXT); INSERT INTO markers VALUES ('upgraded');");
  }
  fs.writeFileSync(nextSidecar, '{"upgraded":true}');
  fs.writeFileSync(removed, "obsolete");
  // This is the durable plan shape written by shipped copy-and-swap upgrades.
  const plan = {
    appVersion,
    ops: [
      { live, next, kind: "replace" },
      { live: sidecar, next: nextSidecar, kind: "add" },
      { live: removed, kind: "remove" },
    ],
  };
  fs.writeFileSync(path.join(workDir, "plan.json"), JSON.stringify(plan));

  // Ruled fallback (R41/R42): historical copy-and-swap plans MUST HOLD before any rename,
  // sidecar add, or obsolete removal, preserving the live DB, plan, and all shadow files.
  await expect(replayInterruptedStateUpgrade(env, stateDir, { info: () => {} })).rejects.toThrow(
    /HOLD:.*Historical interrupted copy-and-swap/i,
  );

  using intact = new DatabaseSync(live, { readOnly: true });
  expect(intact.prepare("SELECT value FROM markers").all()).toEqual([{ value: "original" }]);
  expect(intact.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
  expect(fs.existsSync(`${live}.pre-${appVersion}`)).toBe(false);
  expect(fs.existsSync(sidecar)).toBe(false);
  expect(fs.existsSync(removed)).toBe(true);
  expect(fs.existsSync(path.join(workDir, "plan.json"))).toBe(true);
  expect(fs.existsSync(path.join(stateDir, `${APPLIED_UPGRADE_PREFIX}${appVersion}.json`))).toBe(
    false,
  );
});

it("refuses with named HOLD before the startup guard on a shipped interrupted WAL plan while preserving the staged commit", async () => {
  vi.spyOn(processRole, "getDatabaseProcessRole").mockReturnValue("gateway");
  const root = dirs.make("state-upgrade-replay-");
  const stateDir = path.join(root, "state");
  const env = {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
  };
  const appVersion = "2026.11.10";
  const workDir = path.join(stateDir, `.upgrade-${appVersion}-123-456`);
  const shadow = path.join(workDir, "state");
  const live = path.join(stateDir, "state", "openclaw.sqlite");
  const next = path.join(shadow, "state", "openclaw.sqlite");
  fs.mkdirSync(path.dirname(live), { recursive: true });
  fs.mkdirSync(path.dirname(next), { recursive: true });
  fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify({ gateway: { mode: "local" } }));

  // Produce a real WAL-only commit and a coherent staged image, as the shipped
  // private migration did. The live main is deliberately the pre-commit image.
  {
    using source = new DatabaseSync(path.join(root, "source.sqlite"));
    source.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    source.exec(getOpenClawStatePredecessorSchema(41));
    source.exec(`PRAGMA user_version = 41;
      INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
        VALUES ('primary', 'global', 41, 1, 1);
      INSERT INTO config_machine_state VALUES ('state.schema.contentVersion', '41', 1);
      INSERT INTO config_machine_state VALUES ('auth.sharedStore', '{"location":"state-db"}', 1);
      PRAGMA wal_checkpoint(TRUNCATE);`);
    source
      .prepare("INSERT INTO config_machine_state VALUES (?, ?, ?)")
      .run("replay.committed", '"committed-before-crash"', 1);
    expect(fs.statSync(path.join(root, "source.sqlite-wal")).size).toBeGreaterThan(0);
    fs.copyFileSync(path.join(root, "source.sqlite"), live);
    source.exec(`ALTER TABLE worker_session_placements ADD COLUMN confirmed_loss_recovery_json TEXT;
      PRAGMA user_version = 42;
      UPDATE schema_meta SET schema_version = 42 WHERE meta_key = 'primary';
      UPDATE config_machine_state SET value_json = '42'
        WHERE state_key = 'state.schema.contentVersion';`);
    source.prepare("VACUUM INTO ?").run(next);
    for (const suffix of ["-wal", "-shm"]) {
      fs.copyFileSync(path.join(root, `source.sqlite${suffix}`), `${live}${suffix}`);
    }
  }
  const plan = {
    appVersion,
    ops: [
      { kind: "remove", live: `${live}-wal` },
      { kind: "remove", live: `${live}-shm` },
      { kind: "replace", live, next },
    ],
  };
  fs.writeFileSync(path.join(workDir, "plan.json"), JSON.stringify(plan));
  fs.linkSync(`${live}-wal`, `${live}-wal.pre-${appVersion}`);
  fs.rmSync(`${live}-wal`);
  fs.rmSync(`${live}-shm`);

  let guardCalled = false;
  await expect(
    withLiveStateReads(async () => {
      await upgradeStateOnGatewayStart(env, () => {
        guardCalled = true;
        return false;
      });
    }),
  ).rejects.toThrow(/HOLD:.*Historical interrupted copy-and-swap/i);
  expect(guardCalled).toBe(false);
  await closeOpenClawStateDatabaseAsync();
  // Both the staged WAL commit and the preserved pre-upgrade WAL remain intact for offline recovery.
  using staged = new DatabaseSync(next, { readOnly: true });
  expect(
    staged
      .prepare("SELECT value_json FROM config_machine_state WHERE state_key = 'replay.committed'")
      .get(),
  ).toEqual({ value_json: '"committed-before-crash"' });
  expect(fs.existsSync(`${live}-wal.pre-${appVersion}`)).toBe(true);
  expect(fs.existsSync(path.join(workDir, "plan.json"))).toBe(true);
  expect(fs.existsSync(path.join(stateDir, `.upgraded-${appVersion}.json`))).toBe(false);
});

it("refuses with named HOLD before asking the startup guard when a historical config plan exists", async () => {
  const stateDir = dirs.make("state-upgrade-replay-guard-");
  const env = {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
  };
  const workDir = path.join(stateDir, ".upgrade-2026.11.10-123-456");
  fs.mkdirSync(workDir);
  const next = path.join(workDir, "openclaw.json");
  const settled = JSON.stringify({ gateway: { mode: "local" } });
  fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, "{ interrupted config");
  fs.writeFileSync(next, settled);
  fs.writeFileSync(
    path.join(workDir, "plan.json"),
    JSON.stringify({
      appVersion: "2026.11.10",
      ops: [{ kind: "replace", live: env.OPENCLAW_CONFIG_PATH, next }],
    }),
  );

  let guarded = false;
  await expect(
    upgradeStateOnGatewayStart(env, () => {
      guarded = true;
      return false;
    }),
  ).rejects.toThrow(/HOLD:.*Historical interrupted copy-and-swap/i);
  expect(guarded).toBe(false);
  expect(fs.readFileSync(env.OPENCLAW_CONFIG_PATH, "utf8")).toBe("{ interrupted config");
  expect(fs.readFileSync(next, "utf8")).toBe(settled);
  expect(fs.existsSync(path.join(workDir, "plan.json"))).toBe(true);
  expect(fs.existsSync(path.join(stateDir, "state", "openclaw.sqlite"))).toBe(false);
});

it("refuses with named HOLD (never silently proceeding) when reading a historical plan.json fails with EIO or invalid JSON (R42-3)", async () => {
  const { inspectPendingNonTrialPairRollbackHold } =
    await import("./state-upgrade-pair-rollback.js");
  const stateDir = dirs.make("state-upgrade-replay-read-eio-");
  const env = {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
  };
  const workDir = path.join(stateDir, `${UPGRADE_WORK_PREFIX}2026.11.10-123-456`);
  fs.mkdirSync(workDir, { recursive: true });
  const planPath = path.join(workDir, "plan.json");
  fs.writeFileSync(planPath, JSON.stringify({ appVersion: "2026.11.10", ops: [] }));

  // 1. EIO reading valid plan.json -> named HOLD before startup guard or admission!
  const realRead = fs.readFileSync;
  vi.spyOn(fs, "readFileSync").mockImplementation(((...args: unknown[]) => {
    if (String(args[0]) === planPath) {
      throw Object.assign(new Error("EIO: plan.json read failed"), { code: "EIO" });
    }
    return (realRead as (...a: unknown[]) => unknown)(...args);
  }) as typeof fs.readFileSync);
  try {
    let guardCalled = false;
    await expect(
      upgradeStateOnGatewayStart(env, () => {
        guardCalled = true;
        return false;
      }),
    ).rejects.toThrow(/HOLD:.*unreadable.*EIO/i);
    expect(guardCalled).toBe(false);
    expect(inspectPendingNonTrialPairRollbackHold(stateDir)).toMatch(/HOLD:.*unreadable.*EIO/i);
  } finally {
    vi.restoreAllMocks();
  }

  // 2. Malformed JSON in plan.json -> named HOLD (preserved on disk)!
  fs.writeFileSync(planPath, "{corrupt-plan-json");
  await expect(replayInterruptedStateUpgrade(env, stateDir, { info: () => {} })).rejects.toThrow(
    /HOLD:.*unreadable/i,
  );
  expect(fs.readFileSync(planPath, "utf8")).toBe("{corrupt-plan-json");
});
