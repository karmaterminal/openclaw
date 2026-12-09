import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { getLoadablePath } from "sqlite-vec";
import { afterAll, expect, it } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../helpers/temp-dir.js";

const temporaryDirectories: string[] = [];
const root = fileURLToPath(new URL("../..", import.meta.url));
const proof =
  process.env.OPENCLAW_COPY_PROOF_SCRIPT ??
  path.join(root, "scripts/deploy-bridge-42-copy-proof.mts");
const ddl = fs.readFileSync(
  new URL("../fixtures/sqlite/openclaw-agent-schema-fork-v42.sql", import.meta.url),
  "utf8",
);

afterAll(() => cleanupTempDirs(temporaryDirectories));

function stageFork42(): string {
  const filename = path.join(
    makeTempDir(temporaryDirectories, "bridge-copy-proof-"),
    "agent.sqlite",
  );
  using db = new DatabaseSync(filename, { allowExtension: true });
  db.loadExtension(getLoadablePath());
  db.exec(ddl);
  db.exec("PRAGMA user_version = 42");
  db.prepare(
    "INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("primary", "agent", 42, "main", 1, 1);
  db.prepare(
    "INSERT OR IGNORE INTO session_key_contract (id, main_key, updated_at) VALUES (?, ?, ?)",
  ).run(1, "main", 0);
  db.prepare(
    "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, ?)",
  ).run("agent:main:synthetic", "synthetic", '{"sessionId":"synthetic","updatedAt":1}', 1);
  db.exec("UPDATE session_nodes SET entry_valid = 1");
  db.exec(
    "CREATE VIRTUAL TABLE memory_index_chunks_vec USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3])",
  );
  db.prepare("INSERT INTO memory_index_chunks_vec (id, embedding) VALUES (?, ?)").run(
    "synthetic",
    "[1, 2, 3]",
  );
  return filename;
}

function runProof(filename: string, env: NodeJS.ProcessEnv = process.env, args: string[] = []) {
  return spawnSync("node", ["--import", "./scripts/tsx.mjs", proof, filename, "main", ...args], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
}

it("preserves and counts a synthetic fork-42 vec0 table and its shadows on a copy", () => {
  const result = runProof(stageFork42());
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('"name": "memory_index_chunks_vec"');
  expect(result.stdout).toContain('"shadowTables": [');
  expect(result.stdout).toContain('"memory_index_chunks_vec_info"');
  expect(result.stdout).toContain('"memory_index_chunks_vec": 1');
  expect(result.stdout).toContain("VERDICT: PASS");
});

it("rejects a non-fork-42 version before migration", () => {
  const filename = stageFork42();
  const tempParent = makeTempDir(temporaryDirectories, "bridge-copy-rejected-parent-");
  {
    using db = new DatabaseSync(filename);
    db.exec("PRAGMA user_version = 41; UPDATE schema_meta SET schema_version = 41");
  }
  const sourceBytes = fs.readFileSync(filename);
  const result = runProof(filename, { ...process.env, TMPDIR: tempParent });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("VERDICT: FAIL (copy is not the fork-42 authority signature");
  expect(result.stdout).toContain('"sourceCustody": {');
  expect(fs.readFileSync(filename)).toEqual(sourceBytes);
  expect(
    fs.readdirSync(tempParent).filter((name) => name.startsWith("openclaw-deploy-bridge-42-")),
  ).toEqual([]);
});

it("rejects an ambient config path that survives process isolation", () => {
  const directory = makeTempDir(temporaryDirectories, "bridge-copy-env-leak-");
  const outsideConfig = path.join(directory, "ambient.json");
  fs.writeFileSync(outsideConfig, "{}\n");
  const preload = path.join(directory, "keep-ambient-config.cjs");
  fs.writeFileSync(
    preload,
    `const original = process.env;
Object.defineProperty(process, "env", {
  value: new Proxy(original, {
    set(target, key, value) {
      return key === "OPENCLAW_CONFIG_PATH" ? true : Reflect.set(target, key, value);
    },
  }),
});\n`,
  );
  const result = runProof(stageFork42(), {
    ...process.env,
    OPENCLAW_CONFIG_PATH: outsideConfig,
    NODE_OPTIONS: `--require=${preload}`,
  });
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain("VERDICT: FAIL (isolation path escaped temporary root: config)");
});

function runWithSqlite3Mutation(filename: string, sidecar: boolean, args: string[] = []) {
  const directory = makeTempDir(temporaryDirectories, "bridge-copy-source-change-");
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
process.exit(result.status ?? 1);\n`,
    { mode: 0o755 },
  );
  return runProof(
    filename,
    {
      ...process.env,
      PATH: `${directory}${path.delimiter}${process.env.PATH ?? ""}`,
    },
    args,
  );
}

it("rejects a source database changed after the read-only backup", () => {
  const result = runWithSqlite3Mutation(stageFork42(), false);
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain("VERDICT: FAIL (source database changed during copy proof)");
});

it("rejects a new source sidecar with no live external owner", () => {
  const result = runWithSqlite3Mutation(stageFork42(), true);
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain("VERDICT: FAIL (source sidecar changed: -shm)");
});

it("rejects a change to an existing source sidecar in strict mode", () => {
  const filename = stageFork42();
  fs.writeFileSync(`${filename}-shm`, "synthetic sidecar");
  const result = runWithSqlite3Mutation(filename, true);
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain("VERDICT: FAIL (source sidecar changed: -shm)");
});

it("removes the isolated copy from the original temp parent before reporting success", () => {
  const tempParent = makeTempDir(temporaryDirectories, "bridge-copy-parent-");
  const result = runProof(stageFork42(), { ...process.env, TMPDIR: tempParent });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("VERDICT: PASS");
  expect(
    fs.readdirSync(tempParent).filter((name) => name.startsWith("openclaw-deploy-bridge-42-")),
  ).toEqual([]);
});

async function withExternalOwner<T>(filename: string, run: () => T): Promise<T> {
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
    const probe = spawnSync("lsof", ["-t", filename], { encoding: "utf8" });
    expect(probe.status).toBe(0);
    expect(probe.stdout.split(/\s+/u)).toContain(String(owner.pid));
    return run();
  } finally {
    owner.kill();
    await once(owner, "exit");
  }
}

it("refuses a source held by another process in strict mode before backup", async () => {
  const filename = stageFork42();
  const sourceBytes = fs.readFileSync(filename);
  const result = await withExternalOwner(filename, () => runProof(filename));
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("VERDICT: FAIL (external source owner present");
  expect(result.stdout).not.toContain('"before": {');
  expect(fs.readFileSync(filename)).toEqual(sourceBytes);
});

it("refuses a sidecar held by another process in strict mode", async () => {
  const filename = stageFork42();
  const sidecar = `${filename}-shm`;
  fs.writeFileSync(sidecar, "synthetic sidecar");
  const result = await withExternalOwner(sidecar, () => runProof(filename));
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("VERDICT: FAIL (external source owner present");
  expect(result.stdout).not.toContain('"before": {');
});

it("never reports unqualified success when an external owner and proof-caused sidecar change coincide", async () => {
  const filename = stageFork42();
  const result = await withExternalOwner(filename, () =>
    runWithSqlite3Mutation(filename, true, ["--live-source"]),
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(
    "VERDICT: PASS-QUALIFIED (external owner present; sidecar attribution impossible)",
  );
  expect(result.stdout).not.toContain("VERDICT: PASS\n");
});

it("keeps the explicit live-source mode qualified without an observed owner", () => {
  const result = runProof(stageFork42(), process.env, ["--live-source"]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(
    "VERDICT: PASS-QUALIFIED (live-source mode; sidecar attribution not strict)",
  );
  expect(result.stdout).not.toContain("VERDICT: PASS\n");
});

it("refuses a failed source owner probe", () => {
  const directory = makeTempDir(temporaryDirectories, "bridge-copy-probe-");
  fs.writeFileSync(path.join(directory, "lsof"), "#!/bin/sh\nexit 13\n", { mode: 0o755 });
  const result = runProof(stageFork42(), {
    ...process.env,
    PATH: `${directory}${path.delimiter}${process.env.PATH ?? ""}`,
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("VERDICT: FAIL (source owner probe failed");
  expect(result.stdout + result.stderr).not.toContain("VERDICT: PASS");
});

it("reports one failure when removal of the temp copy fails", () => {
  const directory = makeTempDir(temporaryDirectories, "bridge-copy-cleanup-");
  const preload = path.join(directory, "reject-cleanup.cjs");
  fs.writeFileSync(
    preload,
    `const fs = require("node:fs");
const path = require("node:path");
const remove = fs.rmSync;
fs.rmSync = (target, options) => {
  if (path.basename(String(target)).startsWith("openclaw-deploy-bridge-42-")) throw new Error("injected cleanup failure");
  return remove(target, options);
};\n`,
  );
  const result = runProof(stageFork42(), {
    ...process.env,
    TMPDIR: directory,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${preload}`].filter(Boolean).join(" "),
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("VERDICT: FAIL (temp copy not removed:");
  expect((result.stdout + result.stderr).match(/VERDICT:/gu)).toHaveLength(1);
});
