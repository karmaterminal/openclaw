import fs from "node:fs";
import path from "node:path";
import {
  normalizeHomeDirValue,
  resolveEffectiveHomeDir,
} from "@openclaw/normalization-core/home-dir";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  listAgentIds,
  readAgentConfigEntry,
  readAgentRosterProperty,
  resolveEffectiveAgentDir,
} from "../agents/agent-scope-config.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { resolveUserPath } from "../utils.js";
import { cloneEnvWithPlatformSemantics } from "./config-env-vars.js";
import {
  coerceConfig,
  normalizeConfigIoDeps,
  parseConfigJson5,
  resolveConfigForRead,
  resolveConfigIncludesForRead,
} from "./io.read-helpers.js";
import { resolveConfigPath } from "./paths.js";
import { resolveSessionStorePathCore } from "./sessions/paths.js";
import {
  listSqliteTargetCandidatePathsForSessionStorePath,
  resolveConcreteSessionStorePath,
} from "./sessions/session-sqlite-target-paths.js";
import { listConfiguredSessionStoreAgentIds } from "./sessions/targets-configured-agents.js";

export class UnresolvedServicePathError extends Error {
  constructor(readonly code: "unresolved_service_home" | "unresolved_service_cwd") {
    super(code);
  }
}

const HOME_PREFIX = /^~(?:[/\\]|$)/u;

function isCwdIndependentPath(value: string): boolean {
  return (
    path.isAbsolute(value) && (process.platform !== "win32" || path.parse(value).root.length > 1)
  );
}

export function prepareAgentStoreInspection(
  env: NodeJS.ProcessEnv,
  { captured, hasServiceCwd }: { captured: boolean; hasServiceCwd: boolean },
) {
  const stateDir = env.OPENCLAW_STATE_DIR?.trim();
  const overrideHome = normalizeHomeDirValue(env.OPENCLAW_HOME);
  const osHome = normalizeHomeDirValue(env.HOME);
  const profileHome = normalizeHomeDirValue(env.USERPROFILE);
  const homeKey = overrideHome ? "OPENCLAW_HOME" : osHome ? "HOME" : undefined;
  const directory = captured ? resolveEffectiveHomeDir(env, () => "") : undefined;
  if (captured && !stateDir && !homeKey) {
    throw new UnresolvedServicePathError("unresolved_service_home");
  }
  const homeBase =
    overrideHome && !HOME_PREFIX.test(overrideHome)
      ? overrideHome
      : (osHome ?? profileHome ?? normalizeHomeDirValue(env.PREFIX));
  const homeNeedsCwd = !hasServiceCwd && homeBase !== undefined && !isCwdIndependentPath(homeBase);
  const checkPath =
    captured && (!hasServiceCwd || !directory)
      ? (locator?: string) => {
          const value = locator?.trim();
          if (!value) {
            return;
          }
          const fromHome = HOME_PREFIX.test(value);
          if (fromHome && !directory) {
            throw new UnresolvedServicePathError("unresolved_service_home");
          }
          if (fromHome ? homeNeedsCwd : !hasServiceCwd && !isCwdIndependentPath(value)) {
            throw new UnresolvedServicePathError("unresolved_service_cwd");
          }
        }
      : undefined;
  checkPath?.(stateDir || "~");
  checkPath?.(env.OPENCLAW_CONFIG_PATH);
  const source =
    homeKey ??
    (profileHome
      ? "USERPROFILE"
      : directory
        ? "captured_platform_home"
        : stateDir
          ? "OPENCLAW_STATE_DIR"
          : "process_default");
  return { homeSource: source, homeDir: homeNeedsCwd ? undefined : directory, checkPath };
}

/** Inspect authored SQLite locators without runtime config, plugin loading, or state access. */
export function readAgentStorePathsFromConfig(
  env: NodeJS.ProcessEnv,
  stateDir: string,
  inspection?: ReturnType<typeof prepareAgentStoreInspection>,
): string[] {
  const readEnv = cloneEnvWithPlatformSemantics(env);
  readEnv.OPENCLAW_STATE_DIR = stateDir;
  if (inspection?.checkPath) {
    for (const root of readEnv.OPENCLAW_INCLUDE_ROOTS?.split(path.delimiter) ?? []) {
      inspection.checkPath(root);
    }
  }
  const configPath = resolveConfigPath(readEnv, stateDir);
  let raw = "{}";
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch (error) {
    ignoreMissingPath(error);
  }
  const parsed = parseConfigJson5(raw);
  if (!parsed.ok) {
    throw new Error(`Cannot parse agent storage configuration at ${configPath}.`);
  }
  const deps = normalizeConfigIoDeps({ env: readEnv, configPath, observe: false });
  const source = resolveConfigIncludesForRead(parsed.parsed, configPath, deps);
  if (
    !isRecord(source) ||
    ["agents", "session"].some((key) => source[key] !== undefined && !isRecord(source[key]))
  ) {
    throw new Error(`Invalid agent storage configuration at ${configPath}.`);
  }
  const roster = readAgentRosterProperty(source);
  const hasValidStorageLocator = (entry: unknown) =>
    isRecord(entry) && (entry.agentDir === undefined || typeof entry.agentDir === "string");
  if (
    roster &&
    (roster.kind === "entries"
      ? !isRecord(roster.value) ||
        Object.values(roster.value).some((entry) => !hasValidStorageLocator(entry))
      : !Array.isArray(roster.value) ||
        roster.value.some(
          (entry) => !hasValidStorageLocator(entry) || typeof entry.id !== "string",
        ))
  ) {
    throw new Error(`Invalid agent roster at ${configPath}.`);
  }
  if (
    isRecord(source.session) &&
    source.session.store !== undefined &&
    typeof source.session.store !== "string"
  ) {
    throw new Error(`Invalid session storage configuration at ${configPath}.`);
  }
  const resolved = resolveConfigForRead(source, readEnv);
  if (
    resolved.envWarnings.some(
      (warning) =>
        warning.configPath === "session.store" ||
        warning.configPath.endsWith(".agentDir") ||
        (warning.configPath.startsWith("agents.list[") && warning.configPath.endsWith(".id")) ||
        warning.configPath === "acp.defaultAgent" ||
        warning.configPath.startsWith("acp.allowedAgents") ||
        warning.configPath.endsWith(".runtime.type") ||
        warning.configPath.endsWith(".runtime.acp.agent"),
    )
  ) {
    throw new Error(
      `Unresolved environment reference in agent storage configuration at ${configPath}.`,
    );
  }
  const config = coerceConfig(resolved.resolvedConfigRaw);
  const agentIds = listAgentIds(config);
  if (inspection?.homeDir) {
    readEnv.OPENCLAW_HOME = inspection.homeDir;
  }
  const paths = new Set(
    agentIds.map((agentId) => {
      inspection?.checkPath?.(readAgentConfigEntry(config, agentId)?.agentDir);
      return path.join(
        resolveEffectiveAgentDir(config, agentId, { env: readEnv }),
        "openclaw-agent.sqlite",
      );
    }),
  );
  const configuredStore = config.session?.store;
  inspection?.checkPath?.(configuredStore);
  const stores = new Set(
    inspection && resolveConcreteSessionStorePath(configuredStore)
      ? [resolveSessionStorePathCore(configuredStore, { env: readEnv })]
      : listConfiguredSessionStoreAgentIds(config).map((agentId) =>
          resolveSessionStorePathCore(configuredStore, { agentId, env: readEnv }),
        ),
  );
  if (inspection && configuredStore && stores.size === 0) {
    throw new Error("The configured session store requires an agent.");
  }
  for (const store of stores) {
    for (const candidate of listSqliteTargetCandidatePathsForSessionStorePath(store)) {
      paths.add(candidate);
    }
  }
  for (const directory of [readEnv.OPENCLAW_AGENT_DIR, readEnv.PI_CODING_AGENT_DIR]) {
    if (directory?.trim()) {
      inspection?.checkPath?.(directory);
      paths.add(path.join(resolveUserPath(directory, readEnv), "openclaw-agent.sqlite"));
    }
  }
  return [...paths];
}
