import type { DatabaseSync } from "node:sqlite";
import { STATE_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION } from "./openclaw-schema-versions.js";

export const stateContinuationPostgresRetirementMigration = {
  version: STATE_CONTINUATION_POSTGRES_RETIREMENT_SCHEMA_VERSION,
  tables: [],
  columns: [],
  migrate(_db: DatabaseSync, _previousVersion: number): boolean {
    return false;
  },
  applied:
    "Continuation relations retired from PostgreSQL state stores; SQLite keeps them unchanged (v44)",
};
