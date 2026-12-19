import { afterEach, describe, expect, it } from "vitest";
import { createOpenClawContinuationTools } from "../agents/openclaw-tools.continuation.js";
import { resolveContinuationRuntimeConfig } from "../auto-reply/continuation/config.js";
import type { OpenClawConfig } from "../config/types.js";
import { installGatewayDatabaseEngine } from "../gateway/server-database-engine.js";
import { resetDatabaseEngineSelectionForTest } from "../infra/database-engine/context.test-support.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import type { DatabaseEngineSelection } from "../infra/database-engine/types.js";
import {
  ContinuationEngineConfigError,
  installContinuationEngineGate,
  isContinuationEngineGated,
  resolveContinuationEngineGate,
} from "./continuation-engine-gate.js";

const sqlite = { effectiveEngines: resolveDatabaseFamilyEngines({}) };
const enabled = { agents: { defaults: { continuation: { enabled: true } } } } as OpenClawConfig;

afterEach(() => {
  installContinuationEngineGate(sqlite);
  resetDatabaseEngineSelectionForTest();
});

describe("continuation engine gate (S4, D13)", () => {
  it.each([
    [{}, { available: true }],
    [{ engine: "postgres" as const }, { available: false, families: ["state", "agent"] }],
    [
      { families: { state: { engine: "postgres" as const } } },
      { available: false, families: ["state"] },
    ],
    [
      { families: { agent: { engine: "postgres" as const } } },
      { available: false, families: ["agent"] },
    ],
    [{ families: { workboard: { engine: "postgres" as const } } }, { available: true }],
  ])("gates %j as %j", (database, expected) => {
    expect(
      resolveContinuationEngineGate({
        effectiveEngines: resolveDatabaseFamilyEngines({ database }),
      }),
    ).toEqual(expected);
  });

  it("refuses Gateway engine admission when a startup selection is gated and the flag is on (N26c)", async () => {
    const selection: DatabaseEngineSelection = {
      effectiveEngines: resolveDatabaseFamilyEngines({
        database: { families: { state: { engine: "postgres" } } },
      }),
    } as DatabaseEngineSelection;
    await expect(
      installGatewayDatabaseEngine(
        { config: enabled } as Parameters<typeof installGatewayDatabaseEngine>[0],
        selection,
      ),
    ).rejects.toBeInstanceOf(ContinuationEngineConfigError);
    expect(isContinuationEngineGated()).toBe(true);
  });

  it("turns the creation surfaces off in a gated process", () => {
    installContinuationEngineGate({
      effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
    });
    expect(resolveContinuationRuntimeConfig(enabled).enabled).toBe(false);
    expect(createOpenClawContinuationTools({ config: enabled })).toEqual([]);
    installContinuationEngineGate(sqlite);
    expect(resolveContinuationRuntimeConfig(enabled).enabled).toBe(true);
  });
});
