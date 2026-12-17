import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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

function runBuiltCli(args: string[], env: NodeJS.ProcessEnv = process.env, cwd?: string) {
  return spawnSync(process.execPath, [BUILT_ENTRY, ...args], {
    cwd,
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
    expect(pub.env_source).toBe("env_file_bytes");
    expect(pub.env_sha256).toBe(sha256(envBytes));
    expect(pub.global_store_count).toBe(1);
    expect(pub.total_store_count).toBe(pub.agent_store_count + 1);

    // Private output MUST be mode 0600 and match private_output_sha256.
    const st = fs.lstatSync(privateOutPath);
    expect(st.mode & 0o777).toBe(0o600);
    const privRaw = fs.readFileSync(privateOutPath, "utf8");
    expect(sha256(privRaw)).toBe(pub.private_output_sha256);

    const priv = JSON.parse(privRaw);
    expect(priv.cwd_source).toBe("cwd_argument");
    expect(priv.format).toBe("openclaw_state_store_paths_private_v1");
    expect(priv.config_sha256).toBe(pub.config_sha256);
    expect(priv.env_sha256).toBe(pub.env_sha256);
    expect(priv.env_source).toBe(pub.env_source);
    expect(priv.home_source).toBe("HOME");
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
    expect(
      paths.has(path.join(stateDir, "agents", "extra", "agent", "openclaw-agent.sqlite")),
    ).toBe(false);

    // Read-only guarantee: NO database or state/agents directory created.
    expect(fs.existsSync(path.join(stateDir, "state"))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, "agents"))).toBe(false);
  });

  it("refuses a capture without a state root instead of certifying the calling process's home", () => {
    const root = makeTempDir("openclaw-state-enum-home-");
    const caller = path.join(root, "caller");
    const dir = path.join(caller, ".openclaw");
    fs.mkdirSync(dir, { recursive: true });
    const cfg = '{"agents":{"entries":{"caller_only":{}}}}';
    fs.writeFileSync(path.join(dir, "openclaw.json"), cfg);
    const capture = path.join(root, "unit.env");
    fs.writeFileSync(capture, "LANG=C\0HOME=  \0");
    const out = path.join(root, "private.json");
    const args = ["state", "store-paths", "--json", "--private-out", out];
    const processEnv = { HOME: caller };
    const refused = runBuiltCli([...args, "--env-file", capture], processEnv);
    expect(refused.status).toBe(1);
    expect(JSON.parse(refused.stdout)).toEqual({
      format: "openclaw_state_store_paths_public_v1",
      ok: false,
      error: "unresolved_service_home",
    });
    expect(fs.existsSync(out)).toBe(false);

    const processResult = runBuiltCli(args, processEnv);
    expect(processResult.status).toBe(0);
    expect(JSON.parse(processResult.stdout)).toMatchObject({
      ok: true,
      config_sha256: sha256(cfg),
      env_source: "process_env_sorted_nul",
    });
    expect(JSON.parse(fs.readFileSync(out, "utf8"))).toMatchObject({
      home_source: "HOME",
      cwd_source: "process_cwd",
      state_dir: dir,
      env_source: "process_env_sorted_nul",
    });
  });

  it.each(["OPENCLAW_STATE_DIR", "OPENCLAW_HOME", "HOME"])(
    "uses the captured %s without borrowing the caller's home",
    (source) => {
      const root = makeTempDir("openclaw-state-enum-source-");
      const anchor = path.join(root, "service");
      const capture = path.join(root, "unit.env");
      const out = path.join(root, "private.json");
      fs.writeFileSync(
        capture,
        JSON.stringify({ format: "effective_unit_env_v1", env: { [source]: anchor } }),
      );
      const result = runBuiltCli(
        ["state", "store-paths", "--json", "--env-file", capture, "--private-out", out],
        { HOME: path.join(root, "caller") },
      );
      expect(result.status).toBe(0);
      expect(JSON.parse(fs.readFileSync(out, "utf8"))).toMatchObject({
        home_source: source,
        cwd_source: "process_cwd",
        state_dir: source === "OPENCLAW_STATE_DIR" ? anchor : path.join(anchor, ".openclaw"),
      });
    },
  );

  it.each([
    "OPENCLAW_STATE_DIR",
    "OPENCLAW_CONFIG_PATH",
    "OPENCLAW_INCLUDE_ROOTS",
    "OPENCLAW_AGENT_DIR",
    "PI_CODING_AGENT_DIR",
    "HOME",
    "agentDir",
    "session.store",
  ])("requires the service cwd for captured relative %s", (key) => {
    const root = makeTempDir("openclaw-state-enum-cwd-");
    const caller = path.join(root, "caller");
    const service = path.join(root, "service");
    const state = path.join(service, "data");
    const capture = path.join(root, "env.json");
    const out = path.join(root, "private.json");
    fs.mkdirSync(caller);
    fs.mkdirSync(state, { recursive: true });
    const env: NodeJS.ProcessEnv = { HOME: root, OPENCLAW_STATE_DIR: state };
    const agentDir = key === "HOME" ? "~/relative" : key === "agentDir" ? "relative" : undefined;
    const cfg = {
      agents: { entries: { main: { agentDir } } },
      ...(key === "session.store" ? { session: { store: "relative/sessions.json" } } : {}),
    };
    if (key === "OPENCLAW_STATE_DIR") {
      env.OPENCLAW_STATE_DIR = "data";
    } else if (key === "OPENCLAW_CONFIG_PATH") {
      env.OPENCLAW_CONFIG_PATH = "selected.json";
    } else if (key === "HOME") {
      env.HOME = "captured-home";
    } else if (key !== "agentDir" && key !== "session.store") {
      env[key] = "relative";
    }
    const configPath = env.OPENCLAW_CONFIG_PATH
      ? path.join(service, "selected.json")
      : path.join(state, "openclaw.json");
    const configBytes = JSON.stringify(cfg);
    fs.writeFileSync(configPath, configBytes);
    fs.writeFileSync(capture, JSON.stringify({ format: "effective_unit_env_v1", env }));
    const args = ["state", "store-paths", "--json", "--env-file", capture, "--private-out", out];
    const callerEnv = { HOME: caller };
    const refused = runBuiltCli(args, callerEnv, caller);
    expect(refused.status).toBe(1);
    expect(JSON.parse(refused.stdout)).toEqual({
      format: "openclaw_state_store_paths_public_v1",
      ok: false,
      error: "unresolved_service_cwd",
    });
    expect(refused.stderr).not.toContain(root);
    expect(fs.existsSync(out)).toBe(false);
    const accepted = runBuiltCli([...args, "--cwd", service], callerEnv, caller);
    expect(accepted.status).toBe(0);
    expect(JSON.parse(accepted.stdout)).toMatchObject({
      ok: true,
      config_sha256: sha256(configBytes),
    });
    const report = JSON.parse(fs.readFileSync(out, "utf8"));
    expect(report).toMatchObject({
      cwd: service,
      cwd_source: "cwd_argument",
      state_dir: state,
      config_path: configPath,
    });
    if (key === "HOME") {
      expect(report.agent_store_paths).toContain(
        path.join(service, "captured-home", "relative", "openclaw-agent.sqlite"),
      );
    }
    if (
      key === "session.store" ||
      key === "agentDir" ||
      key === "OPENCLAW_AGENT_DIR" ||
      key === "PI_CODING_AGENT_DIR"
    ) {
      expect(report.agent_store_paths).toContain(
        path.join(key === "session.store" ? state : service, "relative", "openclaw-agent.sqlite"),
      );
    }
  });

  it.each(["session.store", "agentDir"])(
    "refuses home-relative %s with only a captured state dir, but accepts an absolute locator",
    (locator) => {
      const root = makeTempDir("openclaw-state-enum-relative-");
      const state = path.join(root, "service-state");
      const capture = path.join(root, "capture.json");
      const out = path.join(root, "private.json");
      const config = path.join(state, "openclaw.json");
      const caller = { HOME: path.join(root, "caller-home") };
      fs.mkdirSync(state);
      fs.writeFileSync(
        capture,
        JSON.stringify({ format: "effective_unit_env_v1", env: { OPENCLAW_STATE_DIR: state } }),
      );
      const args = ["state", "store-paths", "--json", "--env-file", capture, "--private-out", out];
      const configWith = (directory: string) =>
        JSON.stringify(
          locator === "agentDir"
            ? { agents: { entries: { main: { agentDir: directory } } } }
            : { session: { store: `${directory}/sessions.json` } },
        );
      fs.writeFileSync(config, configWith("~/service-only"));
      const refused = runBuiltCli(args, caller);
      expect(refused.status).toBe(1);
      expect(JSON.parse(refused.stdout)).toEqual({
        format: "openclaw_state_store_paths_public_v1",
        ok: false,
        error: "unresolved_service_home",
      });
      expect(fs.existsSync(out)).toBe(false);
      const serviceOnly = path.join(root, "service-only");
      fs.writeFileSync(config, configWith(serviceOnly));
      expect(runBuiltCli(args, caller).status).toBe(0);
      expect(JSON.parse(fs.readFileSync(out, "utf8")).agent_store_paths).toContain(
        path.join(serviceOnly, "openclaw-agent.sqlite"),
      );
      fs.unlinkSync(out);
      fs.writeFileSync(config, configWith("~/service-only"));
      fs.writeFileSync(
        capture,
        JSON.stringify({
          format: "effective_unit_env_v1",
          env: { OPENCLAW_STATE_DIR: state, HOME: root },
        }),
      );
      expect(runBuiltCli(args, caller).status).toBe(0);
      expect(JSON.parse(fs.readFileSync(out, "utf8"))).toMatchObject({
        home_source: "HOME",
        agent_store_paths: expect.arrayContaining([
          path.join(serviceOnly, "openclaw-agent.sqlite"),
        ]),
      });
    },
  );

  it("counts a concrete session store without inventing an owner for an empty roster", () => {
    const root = makeTempDir("openclaw-state-enum-empty-");
    const store = path.join(root, "declared.sqlite");
    const db = new DatabaseSync(store);
    db.exec("CREATE TABLE fixture (id INTEGER PRIMARY KEY)");
    db.close();
    const cfg = path.join(root, "openclaw.json");
    fs.writeFileSync(cfg, JSON.stringify({ agents: { entries: {} }, session: { store } }));
    const out = path.join(root, "private.json");
    const result = runBuiltCli(["state", "store-paths", "--json", "--private-out", out], {
      HOME: root,
      OPENCLAW_STATE_DIR: root,
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      agent_store_count: 1,
      total_store_count: 2,
    });
    expect(JSON.parse(fs.readFileSync(out, "utf8")).agent_store_paths).toEqual([store]);

    fs.unlinkSync(out);
    fs.writeFileSync(
      cfg,
      JSON.stringify({ agents: { entries: {} }, session: { store: "{agentId}.sqlite" } }),
    );
    const unresolved = runBuiltCli(["state", "store-paths", "--json", "--private-out", out], {
      HOME: root,
      OPENCLAW_STATE_DIR: root,
    });
    expect(unresolved.status).toBe(1);
    expect(JSON.parse(unresolved.stdout)).toMatchObject({
      ok: false,
      error: "store_path_enumeration_failed",
    });
    expect(fs.existsSync(out)).toBe(false);
  });

  it("leaves the selected config unchanged when it already occupies the private output path", () => {
    const root = makeTempDir("openclaw-state-enum-existing-");
    const out = path.join(root, "openclaw.json");
    const original = '{"agents":{"entries":{"main":{}}}}\n';
    fs.writeFileSync(out, original, { mode: 0o600 });
    const result = runBuiltCli(["state", "store-paths", "--json", "--private-out", out], {
      HOME: root,
      OPENCLAW_STATE_DIR: root,
    });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({
      format: "openclaw_state_store_paths_public_v1",
      ok: false,
      error: "private_out_write_failed",
    });
    expect(fs.readFileSync(out, "utf8")).toBe(original);
  });

  it("selects only the captured config at built startup even when the ambient config is malformed", () => {
    const root = makeTempDir("openclaw-state-enum-startup-");
    const ambient = path.join(root, "unselected-private-config.json");
    const selected = path.join(root, "selected.json");
    const capture = path.join(root, "capture.json");
    const out = path.join(root, "private.json");
    fs.writeFileSync(ambient, "{ malformed");
    const cfg = '{"agents":{"entries":{"main":{}}}}';
    fs.writeFileSync(selected, cfg);
    fs.writeFileSync(
      capture,
      JSON.stringify({
        format: "effective_unit_env_v1",
        env: { HOME: root, OPENCLAW_CONFIG_PATH: selected },
      }),
    );
    const result = runBuiltCli(
      ["state", "store-paths", "--env-file", capture, "--private-out", out, "--json"],
      { HOME: root, OPENCLAW_CONFIG_PATH: ambient },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain(ambient);
    expect(result.stderr).not.toContain(ambient);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, config_sha256: sha256(cfg) });
    expect(JSON.parse(fs.readFileSync(out, "utf8")).config_path).toBe(selected);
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
    const unresolved = runBuiltCli(["state", "store-paths", "--json", "--private-out", privOut], {
      OPENCLAW_STATE_DIR: stateDir,
      HOME: root,
    });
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
