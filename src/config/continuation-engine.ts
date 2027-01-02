import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import type { OpenClawConfig } from "./types.openclaw.js";

/** Continuation runs only with the shared state and the agent data in PostgreSQL. */
export function supportsContinuation(cfg: OpenClawConfig): boolean {
  const engines = resolveDatabaseFamilyEngines(cfg);
  return engines.state === "postgres" && engines.agent === "postgres";
}

/**
 * Where continuation isn't supported, the runtime config says it is off, whatever the config file
 * says; the file is left as it is.
 */
export function applyContinuationEngineRequirement(cfg: OpenClawConfig): OpenClawConfig {
  const continuation = cfg.agents?.defaults?.continuation;
  if (continuation?.enabled !== true || supportsContinuation(cfg)) {
    return cfg;
  }
  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: { ...cfg.agents?.defaults, continuation: { ...continuation, enabled: false } },
    },
  };
}
