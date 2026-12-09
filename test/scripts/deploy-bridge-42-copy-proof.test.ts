import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { getLoadablePath } from "sqlite-vec";
import { afterAll, expect, it } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../helpers/temp-dir.js";

const temporaryDirectories: string[] = [];
const root = fileURLToPath(new URL("../..", import.meta.url));
const proof = path.join(root, "scripts/deploy-bridge-42-copy-proof.mts");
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

function runProof(filename: string) {
  return spawnSync("node", ["--import", "./scripts/tsx.mjs", proof, filename, "main"], {
    cwd: root,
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
  using db = new DatabaseSync(filename);
  db.exec("PRAGMA user_version = 41; UPDATE schema_meta SET schema_version = 41");
  const result = runProof(filename);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("VERDICT: FAIL (copy is not the fork-42 authority signature)");
});
