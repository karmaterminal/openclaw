import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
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
  isContinuationEnabledInConfig,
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

  it("N19: the flag reads as off through every direct reader in a gated process", () => {
    expect(isContinuationEnabledInConfig(enabled)).toBe(true);
    installContinuationEngineGate({
      effectiveEngines: resolveDatabaseFamilyEngines({
        database: { families: { agent: { engine: "postgres" } } },
      }),
    });
    expect(isContinuationEnabledInConfig(enabled)).toBe(false);
    expect(isContinuationEnabledInConfig(undefined)).toBe(false);
  });

  it("N19 ratchet: no production code reads continuation.enabled except through the gate", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const files = execFileSync("git", ["ls-files", "-z", "--", "src"], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    })
      .split("\0")
      .filter(
        (file) =>
          file.endsWith(".ts") && !/\.test\.ts$|test-support|test-helpers|\.d\.ts$/u.test(file),
      );
    // The gate itself, the runtime resolver (reads it beside the gate), and the D16 config error,
    // which validates the raw flag against the configured engines.
    const owners = new Set([
      "src/state/continuation-engine-gate.ts",
      "src/auto-reply/continuation/config.ts",
      "src/config/zod-schema.ts",
    ]);
    const readers: string[] = [];
    for (const file of files) {
      if (owners.has(file)) {
        continue;
      }
      const text = fs.readFileSync(path.join(repoRoot, file), "utf8");
      for (const match of text.matchAll(
        /defaults\?\.continuation\??\.enabled|\bcontinuation\?\.enabled\b/gu,
      )) {
        readers.push(`${file}:${text.slice(0, match.index).split("\n").length}`);
      }
    }
    expect(readers).toEqual([]);
  });
});
