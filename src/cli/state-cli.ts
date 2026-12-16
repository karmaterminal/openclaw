import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import { readAgentStorePathsFromConfig } from "../config/agent-store-source.js";
import { resolveConfigPath } from "../config/paths.js";
import { resolveStateDir } from "../config/state-dir.js";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";

const PUBLIC_FORMAT = "openclaw_state_store_paths_public_v1";
const PRIVATE_FORMAT = "openclaw_state_store_paths_private_v1";

type StateStorePathsOptions = {
  json?: boolean;
  privateOut?: string;
  envFile?: string;
  cwd?: string;
};

type ParsedEnvResult =
  | { ok: true; env: NodeJS.ProcessEnv; envSha256: string }
  | { ok: false; error: string };

function sha256Buffer(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function parseCapturedEffectiveEnvFile(envFilePath: string): ParsedEnvResult {
  let buf: Buffer;
  try {
    const st = fs.lstatSync(envFilePath);
    if (!st.isFile() || st.isSymbolicLink()) {
      return { ok: false, error: "unreadable_env_file" };
    }
    buf = fs.readFileSync(envFilePath);
  } catch {
    return { ok: false, error: "unreadable_env_file" };
  }
  const envSha256 = sha256Buffer(buf);
  if (buf.length === 0) {
    return { ok: true, env: {}, envSha256 };
  }
  if (buf.includes(0)) {
    const out: NodeJS.ProcessEnv = {};
    for (const part of buf.toString("utf8").split("\0")) {
      if (part.length === 0) {
        continue;
      }
      const eq = part.indexOf("=");
      if (eq <= 0) {
        return { ok: false, error: "unsupported_service_env_format" };
      }
      const key = part.slice(0, eq);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
        return { ok: false, error: "unsupported_service_env_format" };
      }
      out[key] = part.slice(eq + 1);
    }
    return { ok: true, env: out, envSha256 };
  }
  try {
    const parsed: unknown = JSON.parse(buf.toString("utf8"));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      // SAFETY: Guarded above as a non-null, non-array object before reading the format field.
      (parsed as Record<string, unknown>).format !== "effective_unit_env_v1"
    ) {
      return { ok: false, error: "unsupported_service_env_format" };
    }
    // SAFETY: Guarded above as a non-null, non-array object with format === "effective_unit_env_v1".
    const rawEnv = (parsed as Record<string, unknown>).env;
    if (!rawEnv || typeof rawEnv !== "object" || Array.isArray(rawEnv)) {
      return { ok: false, error: "unsupported_service_env_format" };
    }
    const out: NodeJS.ProcessEnv = {};
    // SAFETY: Guarded immediately above as a non-null, non-array object.
    for (const [k, v] of Object.entries(rawEnv as Record<string, unknown>)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(k) || typeof v !== "string") {
        return { ok: false, error: "unsupported_service_env_format" };
      }
      out[k] = v;
    }
    return { ok: true, env: out, envSha256 };
  } catch {
    return { ok: false, error: "unsupported_service_env_format" };
  }
}

function hashProcessEnv(env: NodeJS.ProcessEnv): string {
  const parts: string[] = [];
  for (const key of Object.keys(env).toSorted()) {
    const val = env[key];
    if (typeof val === "string") {
      parts.push(`${key}=${val}`);
    }
  }
  return sha256Buffer(parts.join("\0"));
}

function readBuildInfoCommit(): string | null {
  const packageRoot = resolveOpenClawPackageRootSync({
    argv1: process.argv[1],
    cwd: process.cwd(),
    moduleUrl: import.meta.url,
  });
  if (!packageRoot) {
    return null;
  }
  const buildInfoPath = path.join(packageRoot, "dist", "build-info.json");
  try {
    // SAFETY: dist/build-info.json is a JSON object whose optional commit field is type-checked below.
    const parsed = JSON.parse(fs.readFileSync(buildInfoPath, "utf8")) as { commit?: unknown };
    return typeof parsed?.commit === "string" && parsed.commit.trim().length > 0
      ? parsed.commit.trim().toLowerCase()
      : null;
  } catch {
    return null;
  }
}

function writePublicJson(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

function failPublic(error: string): void {
  writePublicJson({
    format: PUBLIC_FORMAT,
    ok: false,
    error,
  });
  process.exitCode = 1;
}

export function runStateStorePathsCommand(opts: StateStorePathsOptions): void {
  const privateOutRaw = typeof opts.privateOut === "string" ? opts.privateOut.trim() : "";
  if (!privateOutRaw) {
    failPublic("missing_private_out_path");
    return;
  }
  const privateOutPath = path.resolve(privateOutRaw);

  let effectiveEnv: NodeJS.ProcessEnv;
  let envSha256: string;
  if (typeof opts.envFile === "string" && opts.envFile.trim().length > 0) {
    const parsed = parseCapturedEffectiveEnvFile(path.resolve(opts.envFile.trim()));
    if (!parsed.ok) {
      failPublic(parsed.error);
      return;
    }
    effectiveEnv = parsed.env;
    envSha256 = parsed.envSha256;
  } else {
    effectiveEnv = { ...process.env };
    envSha256 = hashProcessEnv(effectiveEnv);
  }

  const originalCwd = process.cwd();
  let effectiveCwd = originalCwd;
  if (typeof opts.cwd === "string" && opts.cwd.trim().length > 0) {
    const requestedCwd = path.resolve(opts.cwd.trim());
    try {
      process.chdir(requestedCwd);
      effectiveCwd = process.cwd();
    } catch {
      failPublic("invalid_service_cwd");
      return;
    }
  }

  try {
    const stateDir = resolveStateDir(effectiveEnv);
    const configPath = resolveConfigPath(effectiveEnv, stateDir);
    const stateDbPath = path.resolve(resolveOpenClawStateSqlitePath(effectiveEnv));

    let configExists = false;
    let configSha256: string | null = null;
    try {
      const st = fs.statSync(configPath);
      if (st.isFile()) {
        configExists = true;
        configSha256 = sha256Buffer(fs.readFileSync(configPath));
      }
    } catch {
      configExists = false;
      configSha256 = null;
    }

    let rawAgentStorePaths: string[];
    try {
      rawAgentStorePaths = readAgentStorePathsFromConfig(effectiveEnv, stateDir);
    } catch {
      failPublic("store_path_enumeration_failed");
      return;
    }

    const agentStorePaths = [
      ...new Set(rawAgentStorePaths.map((entry) => path.resolve(entry))),
    ].toSorted();
    const buildInfoCommit = readBuildInfoCommit();

    const privatePayload = `${JSON.stringify(
      {
        format: PRIVATE_FORMAT,
        build_info_commit: buildInfoCommit,
        config_exists: configExists,
        config_sha256: configSha256,
        env_sha256: envSha256,
        cwd: effectiveCwd,
        state_dir: stateDir,
        config_path: configPath,
        state_database_path: stateDbPath,
        agent_store_paths: agentStorePaths,
      },
      null,
      2,
    )}\n`;

    try {
      fs.mkdirSync(path.dirname(privateOutPath), { recursive: true });
      fs.writeFileSync(privateOutPath, privatePayload, { encoding: "utf8", mode: 0o600 });
      fs.chmodSync(privateOutPath, 0o600);
    } catch {
      failPublic("private_out_write_failed");
      return;
    }

    writePublicJson({
      format: PUBLIC_FORMAT,
      ok: true,
      build_info_commit: buildInfoCommit,
      config_exists: configExists,
      config_sha256: configSha256,
      env_sha256: envSha256,
      global_store_count: 1,
      agent_store_count: agentStorePaths.length,
      total_store_count: agentStorePaths.length + 1,
      private_output_sha256: sha256Buffer(privatePayload),
    });
  } finally {
    if (process.cwd() !== originalCwd) {
      try {
        process.chdir(originalCwd);
      } catch {
        // Ignore restore failure on exit.
      }
    }
  }
}

export function registerStateCli(program: Command): void {
  const state = program
    .command("state")
    .description("Read-only inspection of configured SQLite store populations");

  state
    .command("store-paths")
    .description(
      "Enumerate configured physical SQLite store paths without creating or migrating databases",
    )
    .option("--json", "Output public digest and count summary as JSON (no paths or env values)")
    .option(
      "--private-out <path>",
      "Write mode-0600 private JSON with resolved physical store paths bound to build/config/env digests",
    )
    .option(
      "--env-file <path>",
      "Captured effective environment file (NUL-delimited env -0 or effective_unit_env_v1 JSON)",
    )
    .option("--cwd <path>", "Service working directory used to resolve relative agentDir entries")
    .action((opts: StateStorePathsOptions) => {
      runStateStorePathsCommand(opts);
    });
}
