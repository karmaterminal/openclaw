export const continuationRetirementOpenEntrypoint = {
  currentModuleUrl: import.meta.url,
  sourceWorkerName: "continuation-postgres-retirement-worker.test-support",
  distWorkerPath: "state/continuation-postgres-retirement-worker.test-support.js",
} as const;

export type ContinuationRetirementOpenInput = {
  family: "agent" | "state";
  /** product: the build's agent or state opener. engine: the engine owner with the same hook. */
  mode: "product" | "engine";
  path: string;
  stateDir: string;
  connection: string;
  schemaPrefix: string;
};

export type ContinuationRetirementOpenResult =
  | { ok: true; version: number }
  | {
      ok: false;
      name: string;
      message: string;
      kind?: string;
      guidance?: string;
      code?: unknown;
      stack?: string;
    };
