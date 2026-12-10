import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../helpers/temp-dir.js";

const directories: string[] = [];
const root = fileURLToPath(new URL("../..", import.meta.url));
const proof = path.join(root, "scripts/deploy-bridge-state42-copy-proof.mts");
// Exact 41dbb17d266d1a393c282d9b580fad378de9579d:src/state/openclaw-state-schema.sql.
// This source runtime declares OPENCLAW_STATE_SCHEMA_VERSION = 39.
const ddl = fs.readFileSync(
  new URL("../fixtures/sqlite/openclaw-state-schema-41db-v39.sql", import.meta.url),
  "utf8",
);

afterAll(() => cleanupTempDirs(directories));

function stageV39() {
  const filename = path.join(makeTempDir(directories, "state42-source-"), "openclaw.sqlite");
  using db = new DatabaseSync(filename);
  db.exec(ddl);
  db.exec("PRAGMA user_version = 39");
  db.prepare(
    "INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at) VALUES ('primary', 'global', 39, 1, 1)",
  ).run();
  db.prepare(
    "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES ('state.schema.contentVersion', '39', 1)",
  ).run();
  db.prepare(`INSERT INTO worker_environments
    (environment_id, provider_id, profile_id, profile_snapshot_json, provision_operation_id,
     state, created_at_ms, updated_at_ms, state_changed_at_ms)
    VALUES ('pending-env', 'synthetic', 'profile', '{}', 'pending-op', 'requested', 1, 1, 1)`).run();
  db.prepare(`INSERT INTO worker_environments
    (environment_id, provider_id, profile_id, profile_snapshot_json, provision_operation_id,
     state, created_at_ms, updated_at_ms, state_changed_at_ms)
    VALUES ('ready-env', 'synthetic', 'profile', '{}', 'ready-op', 'ready', 1, 1, 1)`).run();
  db.prepare(`INSERT INTO operator_approvals
    (cursor_id, approval_id, resolution_ref, kind, status, presentation_json,
     reviewer_device_ids_json, audience_session_keys_json, runtime_epoch,
     created_at_ms, expires_at_ms, updated_at_ms)
    VALUES (7, 'approval', ?, 'exec', 'pending', '{}', '[]', '[]', 'epoch', 1, 100, 1)`).run(
    "r".repeat(43),
  );
  db.prepare(`INSERT INTO worker_session_placements
    (session_id, agent_id, session_key, state, created_at_ms, updated_at_ms, state_changed_at_ms)
    VALUES ('session', 'main', 'agent:main:synthetic', 'local', 1, 1, 1)`).run();
  return filename;
}

function runProof(filename: string, env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, ["--import", "./scripts/tsx.mjs", proof, filename], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 120_000,
  });
}

function expectSourceUntouched(filename: string, before: Buffer) {
  expect(fs.readFileSync(filename)).toEqual(before);
}

it("migrates a populated 41db state v39 copy through the runtime and removes the copy", () => {
  const filename = stageV39();
  const before = fs.readFileSync(filename);
  const parent = makeTempDir(directories, "state42-copy-parent-");
  const result = runProof(filename, { ...process.env, TMPDIR: parent });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("VERDICT: PASS");
  const receipt = JSON.parse(result.stdout.slice(0, result.stdout.indexOf("\nVERDICT:")));
  expect(receipt.proof.before.userVersion).toBe(39);
  expect(receipt.proof.after.userVersion).toBe(42);
  expect(receipt.proof.after.schemaVersion).toBe(42);
  expect(receipt.proof.after.contentVersion).toBe("42");
  expect(receipt.proof.before.acpReplayCompletion).toBeUndefined();
  expect(receipt.proof.after.acpReplayCompletion).toBe("true");
  expect(receipt.runtime.migrationPath).toBe("isolated-activation-inner-sequence");
  expect(receipt.runtime.notExecuted).toEqual([
    "prepareSystemdGatewayActivation service gate",
    "assertRepairable",
    "beforeStatePreparation config-stability checks",
    "acquireWithWait retry wrapper",
  ]);
  expect(receipt.runtime.path).toEqual([
    "prepareDoctorDatabasePreflight:src/cli/gateway-cli/systemd-activation.ts:66",
    "beginDoctorMaintenance:src/cli/gateway-cli/systemd-activation.ts:83-88",
    "prepareDoctorDatabasePreflight:src/cli/gateway-cli/systemd-activation.ts:109",
    "prepareDoctorDatabaseMigrations:src/cli/gateway-cli/systemd-activation.ts:135-141",
    "prepareOpenClawStateDatabaseSchema(doctor):src/cli/gateway-cli/systemd-activation.ts:152",
    "migrateLegacyMediaPersistence:src/cli/gateway-cli/systemd-activation.ts:154",
    "openOpenClawStateDatabaseForDoctor",
    "openOpenClawStateDatabase",
  ]);
  expect(receipt.runtime.path).toContain("openOpenClawStateDatabase");
  expect(receipt.proof.before.counts.worker_environments).toBe(2);
  expect(receipt.proof.after.counts.worker_environments).toBe(2);
  expect(receipt.proof.before.migrationFacts.pendingProvisionCandidates).toBe(1);
  expect(receipt.proof.after.migrationFacts.unavailableProvisionSources).toBe(1);
  expect(receipt.proof.after.migrationFacts.nonNullProvisionSources).toBe(1);
  expect(receipt.proof.after.migrationFacts.nullRequesterProfiles).toBe(1);
  expect(receipt.proof.after.migrationFacts.nullLossRecoveries).toBe(1);
  expect(receipt.proof.catalogDropped).toEqual([]);
  expect(receipt.proof.catalogUnexpected).toEqual([]);
  expect(receipt.proofTree.before).toContain("state/openclaw.sqlite");
  expect(receipt.proofTree.before).toContain("client/credentials.sqlite");
  expect(
    receipt.proofTree.after.every(
      (entry: string) => !path.isAbsolute(entry) && !entry.startsWith(".."),
    ),
  ).toBe(true);
  expect(receipt.cleanup.removed).toBe(true);
  expect(
    fs.readdirSync(parent).filter((name) => name.startsWith("openclaw-state42-copy-proof-")),
  ).toEqual([]);
  expectSourceUntouched(filename, before);
});

it.each([40, 42])("refuses state version %i before migration", (version) => {
  const filename = stageV39();
  {
    using db = new DatabaseSync(filename);
    db.exec(`PRAGMA user_version = ${version}; UPDATE schema_meta SET schema_version = ${version}`);
  }
  const before = fs.readFileSync(filename);
  const result = runProof(filename);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("VERDICT: FAIL (copy is not state schema 39");
  expectSourceUntouched(filename, before);
});

async function withExternalOwner(filename: string, run: () => void) {
  const owner = spawn(
    process.execPath,
    [
      "-e",
      'const fs = require("node:fs"); fs.openSync(process.argv[1], "r"); process.stdout.write("ready\\n"); setInterval(() => {}, 1000)',
      filename,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  try {
    await once(owner.stdout, "data");
    run();
  } finally {
    owner.kill();
    await once(owner, "exit");
  }
}

it("refuses a source held by another process before backup", async () => {
  const filename = stageV39();
  const before = fs.readFileSync(filename);
  await withExternalOwner(filename, () => {
    const result = runProof(filename);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("VERDICT: FAIL (external source owner present");
  });
  expectSourceUntouched(filename, before);
});

it("refuses a source sidecar held by another process before backup", async () => {
  const filename = stageV39();
  const sidecar = `${filename}-shm`;
  fs.writeFileSync(sidecar, "synthetic sidecar");
  const before = fs.readFileSync(filename);
  await withExternalOwner(sidecar, () => {
    const result = runProof(filename);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("VERDICT: FAIL (external source owner present");
  });
  expectSourceUntouched(filename, before);
  expect(fs.readFileSync(sidecar, "utf8")).toBe("synthetic sidecar");
});

function runWithBackupMutation(filename: string, sidecar: boolean) {
  const directory = makeTempDir(directories, "state42-mutation-");
  const sqlite3 = spawnSync("which", ["sqlite3"], { encoding: "utf8" }).stdout.trim();
  const wrapper = path.join(directory, "sqlite3");
  fs.writeFileSync(
    wrapper,
    `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const result = spawnSync(${JSON.stringify(sqlite3)}, process.argv.slice(2), { encoding: "utf8" });
process.stdout.write(result.stdout ?? "");
process.stderr.write(result.stderr ?? "");
if (result.status === 0) fs.appendFileSync(process.argv[3] + ${JSON.stringify(sidecar ? "-shm" : "")}, "changed-after-backup");
process.exit(result.status ?? 1);
`,
    { mode: 0o755 },
  );
  return runProof(filename, {
    ...process.env,
    PATH: `${directory}${path.delimiter}${process.env.PATH ?? ""}`,
  });
}

it("refuses a source changed after the backup without further writing it", () => {
  const filename = stageV39();
  const before = fs.readFileSync(filename);
  const result = runWithBackupMutation(filename, false);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("source database changed during copy proof");
  expectSourceUntouched(filename, Buffer.concat([before, Buffer.from("changed-after-backup")]));
});

it("refuses a source sidecar changed after the backup", () => {
  const filename = stageV39();
  const before = fs.readFileSync(filename);
  const result = runWithBackupMutation(filename, true);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("source sidecar changed: -shm");
  expectSourceUntouched(filename, before);
  expect(fs.readFileSync(`${filename}-shm`, "utf8")).toBe("changed-after-backup");
});

it("refuses an ambient config path that survives process isolation", () => {
  const filename = stageV39();
  const before = fs.readFileSync(filename);
  const directory = makeTempDir(directories, "state42-ambient-");
  const config = path.join(directory, "ambient.json");
  fs.writeFileSync(config, "{}\n");
  const preload = path.join(directory, "retain-config.cjs");
  fs.writeFileSync(
    preload,
    `const original = process.env;
Object.defineProperty(process, "env", { value: new Proxy(original, {
  set(target, key, value) { return key === "OPENCLAW_CONFIG_PATH" ? true : Reflect.set(target, key, value); },
}) });\n`,
  );
  const result = runProof(filename, {
    ...process.env,
    OPENCLAW_CONFIG_PATH: config,
    NODE_OPTIONS: `--require=${preload}`,
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("isolation path escaped temporary root: config");
  expectSourceUntouched(filename, before);
});

function runWithCatalogMutation(filename: string, sql: string) {
  const directory = makeTempDir(directories, "state42-catalog-mutation-");
  const preload = path.join(directory, "mutate-after-migration.cjs");
  fs.writeFileSync(
    preload,
    `const sqlite = require("node:sqlite");
const prepare = sqlite.DatabaseSync.prototype.prepare;
let injected = false;
sqlite.DatabaseSync.prototype.prepare = function (sql) {
  if (!injected && sql === "PRAGMA integrity_check" &&
      new Error().stack.includes("at inspect (") &&
      prepare.call(this, "PRAGMA user_version").get().user_version === 42) {
    const filename = prepare.call(this, "PRAGMA database_list").all()[0].file;
    const writer = new sqlite.DatabaseSync(filename);
    try { writer.exec(${JSON.stringify(sql)}); } finally { writer.close(); }
    injected = true;
  }
  return prepare.call(this, sql);
};\n`,
  );
  return runProof(filename, { ...process.env, NODE_OPTIONS: `--require=${preload}` });
}

it("rejects an unexpected catalog drop in the migrated copy", () => {
  const filename = stageV39();
  const before = fs.readFileSync(filename);
  const result = runWithCatalogMutation(filename, "DROP TABLE diagnostic_events");
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/unexpected catalog entries: .*diagnostic_events/u);
  expectSourceUntouched(filename, before);
});

it.each([
  ["index", "CREATE INDEX unexpected_catalog_index ON diagnostic_events(created_at)"],
  [
    "trigger",
    "CREATE TRIGGER unexpected_catalog_trigger AFTER INSERT ON diagnostic_events BEGIN SELECT 1; END",
  ],
])("rejects an unexpected %s in the migrated copy", (kind, sql) => {
  const filename = stageV39();
  const before = fs.readFileSync(filename);
  const result = runWithCatalogMutation(filename, sql);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`unexpected_catalog_${kind}`);
  expectSourceUntouched(filename, before);
});
