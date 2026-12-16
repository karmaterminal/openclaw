import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const BUILT_ENTRY = path.join(REPO_ROOT, "dist", "entry.js");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function runBuiltCli(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [BUILT_ENTRY, ...args], {
    encoding: "utf8",
    env: {
      PATH: env.PATH ?? process.env.PATH ?? "/usr/bin:/bin",
      ...env,
    },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("openclaw state store-paths --json (built CLI boundary)", () => {
  it("enumerates OPENCLAW_AGENT_DIR, PI_CODING_AGENT_DIR, custom session.store, suffixed session SQLite, and relative agentDir vs --cwd with zero DB creation and zero public path/env leakage", () => {
    expect(fs.existsSync(BUILT_ENTRY)).toBe(true);
    const root = makeTempDir("openclaw-state-enum-");
    const stateDir = path.join(root, "state-root");
    const serviceCwd = path.join(root, "service-cwd");
    const outDir = path.join(root, "out");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(serviceCwd, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    // Create a suffixed session SQLite sibling beside custom session.store so the product enumerator
    // discovers both unsuffixed (openclaw-agent.sqlite) and suffixed (openclaw-agent.main.sqlite) candidates.
    const sessDir = path.join(stateDir, "custom-sessions");
    fs.mkdirSync(sessDir, { recursive: true });
    fs.writeFileSync(path.join(sessDir, "openclaw-agent.main.sqlite"), "");

    const cfgPath = path.join(stateDir, "selected-config.json");
    const cfgBody = JSON.stringify({
      agents: {
        entries: {
          main: {
            agentDir: "./rel-main-agent",
            runtime: { type: "acp", acp: { agent: "extra" } },
          },
        },
      },
      session: {
        store: path.join(sessDir, "sessions.json"),
      },
    });
    fs.writeFileSync(cfgPath, cfgBody, "utf8");

    const openclawAgentDir = path.join(root, "secret-oad-marker");
    const piAgentDir = path.join(root, "secret-pi-marker");
    const envFilePath = path.join(root, "service.env");
    const envBytes = Buffer.from(
      [
        `HOME=${root}`,
        `OPENCLAW_STATE_DIR=${stateDir}`,
        `OPENCLAW_CONFIG_PATH=${cfgPath}`,
        `OPENCLAW_AGENT_DIR=${openclawAgentDir}`,
        `PI_CODING_AGENT_DIR=${piAgentDir}`,
      ].join("\0") + "\0",
      "utf8",
    );
    fs.writeFileSync(envFilePath, envBytes, { mode: 0o600 });

    const privateOutPath = path.join(outDir, "store-paths.private.json");
    const res = runBuiltCli([
      "state",
      "store-paths",
      "--json",
      "--private-out",
      privateOutPath,
      "--env-file",
      envFilePath,
      "--cwd",
      serviceCwd,
    ]);
    expect(res.status, `stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);

    // Public stdout MUST NOT leak any path or env value.
    for (const secret of [
      stateDir,
      serviceCwd,
      cfgPath,
      "secret-oad-marker",
      "secret-pi-marker",
      "rel-main-agent",
      "openclaw-agent.main.sqlite",
    ]) {
      expect(res.stdout).not.toContain(secret);
      expect(res.stderr).not.toContain(secret);
    }

    const pub = JSON.parse(res.stdout);
    expect(pub.format).toBe("openclaw_state_store_paths_public_v1");
    expect(pub.ok).toBe(true);
    expect(pub.config_exists).toBe(true);
    expect(pub.config_sha256).toBe(sha256(cfgBody));
    expect(pub.env_sha256).toBe(sha256(envBytes));
    expect(pub.global_store_count).toBe(1);
    expect(pub.total_store_count).toBe(pub.agent_store_count + 1);

    // Private output MUST be mode 0600 and match private_output_sha256.
    const st = fs.lstatSync(privateOutPath);
    expect(st.mode & 0o777).toBe(0o600);
    const privRaw = fs.readFileSync(privateOutPath, "utf8");
    expect(sha256(privRaw)).toBe(pub.private_output_sha256);

    const priv = JSON.parse(privRaw);
    expect(priv.format).toBe("openclaw_state_store_paths_private_v1");
    expect(priv.config_sha256).toBe(pub.config_sha256);
    expect(priv.env_sha256).toBe(pub.env_sha256);
    expect(priv.build_info_commit).toBe(pub.build_info_commit);
    expect(priv.state_database_path).toBe(path.join(stateDir, "state", "openclaw.sqlite"));

    // Verify ALL D31 override paths are present and relative agentDir resolved against serviceCwd (not stateDir).
    const paths = new Set<string>(priv.agent_store_paths);
    expect(paths.has(path.join(serviceCwd, "rel-main-agent", "openclaw-agent.sqlite"))).toBe(true);
    expect(paths.has(path.join(openclawAgentDir, "openclaw-agent.sqlite"))).toBe(true);
    expect(paths.has(path.join(piAgentDir, "openclaw-agent.sqlite"))).toBe(true);
    expect(paths.has(path.join(sessDir, "openclaw-agent.sqlite"))).toBe(true);
    expect(paths.has(path.join(sessDir, "openclaw-agent.main.sqlite"))).toBe(true);
    // ACP extra shares the explicit session.store rather than inventing agents/extra/agent/openclaw-agent.sqlite.
    expect(paths.has(path.join(stateDir, "agents", "extra", "agent", "openclaw-agent.sqlite"))).toBe(
      false,
    );

    // Read-only guarantee: NO database or state/agents directory created.
    expect(fs.existsSync(path.join(stateDir, "state"))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, "agents"))).toBe(false);
  });

  it("refuses missing --private-out and unresolved env references with fixed codes and zero path/env leaks", () => {
    const root = makeTempDir("openclaw-state-enum-neg-");
    const stateDir = path.join(root, "state-root");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, "openclaw.json"),
      JSON.stringify({ session: { store: "${MISSING_STORE_VAR_D32}" } }),
      "utf8",
    );

    const noOut = runBuiltCli(["state", "store-paths", "--json"], {
      OPENCLAW_STATE_DIR: stateDir,
      HOME: root,
    });
    expect(noOut.status).toBe(1);
    expect(JSON.parse(noOut.stdout)).toEqual({
      format: "openclaw_state_store_paths_public_v1",
      ok: false,
      error: "missing_private_out_path",
    });

    const privOut = path.join(root, "priv.json");
    const unresolved = runBuiltCli(
      ["state", "store-paths", "--json", "--private-out", privOut],
      { OPENCLAW_STATE_DIR: stateDir, HOME: root },
    );
    expect(unresolved.status).toBe(1);
    expect(unresolved.stdout).not.toContain(stateDir);
    expect(unresolved.stdout).not.toContain("MISSING_STORE_VAR_D32");
    expect(JSON.parse(unresolved.stdout)).toEqual({
      format: "openclaw_state_store_paths_public_v1",
      ok: false,
      error: "store_path_enumeration_failed",
    });
    expect(fs.existsSync(privOut)).toBe(false);
  });

  it("refuses with missing_build_info_commit and writes no private file when build identity is absent", () => {
    const root = makeTempDir("openclaw-state-enum-nobuild-");
    const fakePkg = path.join(root, "pkg");
    const fakeDist = path.join(fakePkg, "dist");
    const stateDir = path.join(root, "state-root");
    fs.mkdirSync(fakeDist, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    for (const entry of fs.readdirSync(REPO_ROOT)) {
      if (entry === "dist" || entry === ".git") {
        continue;
      }
      fs.symlinkSync(path.join(REPO_ROOT, entry), path.join(fakePkg, entry));
    }
    // Copy dist/ without build-info.json so import.meta.url resolves inside fakePkg (no symlink back to REPO_ROOT/dist).
    fs.cpSync(path.join(REPO_ROOT, "dist"), fakeDist, {
      recursive: true,
      filter: (src) => path.basename(src) !== "build-info.json",
    });
    fs.writeFileSync(
      path.join(stateDir, "openclaw.json"),
      JSON.stringify({ agents: { entries: { main: {} } } }),
      "utf8",
    );

    const privOut = path.join(root, "should-not-exist.json");
    const res = spawnSync(
      process.execPath,
      [path.join(fakeDist, "entry.js"), "state", "store-paths", "--json", "--private-out", privOut],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: root,
          OPENCLAW_STATE_DIR: stateDir,
        },
      },
    );
    expect(res.status).toBe(1);
    expect(JSON.parse(res.stdout)).toEqual({
      format: "openclaw_state_store_paths_public_v1",
      ok: false,
      error: "missing_build_info_commit",
    });
    expect(fs.existsSync(privOut)).toBe(false);
  });
});
