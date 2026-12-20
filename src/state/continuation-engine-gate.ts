import type { DatabaseEngineSelection } from "../infra/database-engine/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { setContinuationCustodyEngineGate } from "./continuation-custody-presence.js";

export type ContinuationEngineGate =
  | { available: true }
  | { available: false; families: Array<"state" | "agent"> };

const gate = resolveGlobalSingleton(Symbol.for("openclaw.continuationEngineGate"), () => ({
  current: undefined as ContinuationEngineGate | undefined,
}));

export function resolveContinuationEngineGate(
  selection: Pick<DatabaseEngineSelection, "effectiveEngines">,
): ContinuationEngineGate {
  const families = (["state", "agent"] as const).filter(
    (family) => selection.effectiveEngines[family] === "postgres",
  );
  return families.length === 0 ? { available: true } : { available: false, families };
}

export function installContinuationEngineGate(
  selection: Pick<DatabaseEngineSelection, "effectiveEngines">,
): ContinuationEngineGate {
  const resolved = resolveContinuationEngineGate(selection);
  gate.current = resolved;
  setContinuationCustodyEngineGate(!resolved.available);
  return resolved;
}

export function isContinuationEngineGated(): boolean {
  return gate.current?.available === false;
}

export function readContinuationEngineGate(): ContinuationEngineGate | undefined {
  return gate.current;
}

/** `agents.defaults.continuation.enabled`, read as off in a gated process (design §16.1). */
export function isContinuationEnabledInConfig(
  config: { agents?: { defaults?: { continuation?: { enabled?: boolean } } } } | null | undefined,
): boolean {
  return config?.agents?.defaults?.continuation?.enabled === true && !isContinuationEngineGated();
}

export class ContinuationEngineConfigError extends Error {
  readonly code = "CONTINUATION_REQUIRES_SQLITE";

  constructor(families: readonly string[]) {
    const named = families.join(" and ");
    super(
      `Continuation requires SQLite state and agent databases for now, and this config selects PostgreSQL for ${named}. Remove agents.defaults.continuation.enabled (or set it to false) to run on PostgreSQL without continuation (startup still checks that no continuation work is recorded), or port ${named} to SQLite with ${families
        .map((family) => `\`openclaw database port --family ${family} --to sqlite\``)
        .join(" and ")}.`,
    );
    this.name = "ContinuationEngineConfigError";
  }
}

export function assertContinuationEnablementAllowed(
  resolved: ContinuationEngineGate,
  config: { agents?: { defaults?: { continuation?: { enabled?: boolean } } } } | undefined,
): void {
  if (!resolved.available && config?.agents?.defaults?.continuation?.enabled === true) {
    throw new ContinuationEngineConfigError(resolved.families);
  }
}
