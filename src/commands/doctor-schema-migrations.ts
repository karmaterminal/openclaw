import nodePath from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import { formatErrorMessage } from "../infra/errors.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { revokeSqliteDatabaseAdmissions } from "../infra/sqlite-database-admission.js";
import { runSqliteIntegrityOperationSync } from "../infra/sqlite-integrity.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import {
  hasUpdateDoctorMigrationCapture,
  runUpdateSqliteMigrationAsync,
} from "../infra/update-doctor-migration-context.js";
import { createUpdateDoctorDatabaseWriteCapture } from "../infra/update-doctor-result.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { agentEngineInput, openAgentEngineStore } from "../state/openclaw-agent-db-engine.js";
import { withAgentDatabaseMaintenanceLease } from "../state/openclaw-agent-db-maintenance-lease.js";
import {
  assertOpenClawAgentMigrationSources,
  ensureOpenClawAgentDatabaseSchemaSteps,
  ensureOpenClawAgentSchema,
} from "../state/openclaw-agent-db-schema.js";
import { repairDoctorStateSchemaAsync } from "../state/openclaw-state-db-doctor-repair.js";
import { isStatePostgres } from "../state/openclaw-state-db-engine.js";
import {
  openOpenClawStateDatabaseForDoctor,
  prepareOpenClawStateDatabaseSchema,
} from "../state/openclaw-state-db.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-maintenance-context.js";
import {
  captureNonTrialPairRollback,
  completeNonTrialPairRollback,
  formatPairRollbackFailure,
  hasPendingNonTrialPairRollback,
  restoreNonTrialPairRollback,
} from "../state/state-upgrade-pair-rollback.js";
import { completeDoctorMigrationBackups } from "./doctor-migration-backup-artifacts.js";
import { backupDoctorMigrationDatabases } from "./doctor-migration-backup.js";

const doctorMigrationLog = createSubsystemLogger("doctor/schema-migrations");

/** Backups precede both callers; agent lease acquisition must not do shared repair. */
async function prepareSharedStateForAgentMaintenance(
  params: Parameters<typeof prepareDoctorDatabaseMigrations>[0],
  changes: string[],
) {
  if (isStatePostgres()) {
    return;
  }
  const prepared = await prepareOpenClawStateDatabaseSchema(
    { env: params.env, integrityCheck: params.check ?? "quick" },
    "doctor-preparation",
  );
  if (prepared.warnings.length > 0) {
    throw new Error(prepared.warnings.join("\n"), { cause: prepared.failure });
  }
  changes.push(...prepared.changes);
  await openOpenClawStateDatabaseForDoctor({ env: params.env });
}

async function prepareUpdateAgentAdditiveSchemas(
  params: Parameters<typeof prepareDoctorDatabaseMigrations>[0],
  changes: string[],
) {
  const targets = params.agentDatabaseTargets;
  if (!hasUpdateDoctorMigrationCapture() || agentEngineInput() || !targets?.length) {
    return;
  }
  await prepareSharedStateForAgentMaintenance(params, changes);
  await withAgentDatabaseMaintenanceLease(
    { env: params.env, processBound: true },
    async (lease) => {
      for (const target of targets) {
        lease.assertOwned();
        const database = openNodeSqliteDatabase(target.path);
        try {
          await runUpdateSqliteMigrationAsync(database, target.path, () => {
            lease.assertOwned();
            return ensureOpenClawAgentSchema(database, target.agentId, target.path);
          });
        } finally {
          database.close();
        }
      }
    },
  );
}

/** Commit the declared version phase before ordinary Doctor maintenance begins. */
export async function prepareDoctorDatabaseMigrations(
  inputParams: Omit<Parameters<typeof backupDoctorMigrationDatabases>[0], "versionMigrationsOnly">,
) {
  const stateDir = nodePath.resolve(resolveStateDir(inputParams.env));
  let params = inputParams;
  if (hasPendingNonTrialPairRollback(stateDir)) {
    const restored = await restoreNonTrialPairRollback(stateDir, doctorMigrationLog);
    if (restored) {
      const [{ prepareAgentDatabaseMigrationDiscovery }, { preflightOpenClawDatabaseSchemas }] =
        await Promise.all([
          import("../infra/state-migrations.media-persistence-targets.js"),
          import("../state/openclaw-database-preflight.js"),
        ]);
      const discovery = prepareAgentDatabaseMigrationDiscovery({
        env: inputParams.env,
        configuredAgentDatabaseTargets: inputParams.agentDatabaseTargets ?? [],
      });
      const restoredTargets = discovery.discovery.schemaTargets;
      const preflight = await preflightOpenClawDatabaseSchemas({
        env: inputParams.env,
        configuredAgentDatabaseTargets: restoredTargets,
      });
      const restoredPending = preflight.pendingMigrations ?? [];
      params = {
        ...inputParams,
        pendingMigrations: restoredPending,
        pendingDatabasePaths: restoredPending.map((entry) => entry.path),
        databasePaths: restoredTargets.map((target) => target.path),
        agentDatabaseTargets: restoredTargets,
      };
    }
  }
  if (!agentEngineInput()) {
    const pendingAgentPaths = new Set(
      (params.pendingMigrations ?? [])
        .filter((migration) => migration.kind === "agent")
        .map((migration) => migration.path),
    );
    const targetsByPath = new Map<string, { agentId: string; path: string }>(
      (params.agentDatabaseTargets ?? [])
        .filter((target) => pendingAgentPaths.has(target.path))
        .map((target) => [target.path, { agentId: target.agentId, path: target.path }]),
    );
    for (const migration of params.pendingMigrations ?? []) {
      if (migration.kind === "agent" && !targetsByPath.has(migration.path)) {
        targetsByPath.set(migration.path, {
          agentId: migration.agentId ?? "main",
          path: migration.path,
        });
      }
    }
    await assertOpenClawAgentMigrationSources([...targetsByPath.values()]);
  }
  const pendingState = params.pendingMigrations?.filter((entry) => entry.kind === "state") ?? [];
  const pendingAgents = params.pendingMigrations?.filter((entry) => entry.kind === "agent") ?? [];
  // Capture the untouched pre-start pair BEFORE backupDoctorMigrationDatabases,
  // which can run session-window repair on a live agent before retrying backup.
  const pairRollback =
    !isStatePostgres() && !agentEngineInput() && pendingState.length > 0 && pendingAgents.length > 0
      ? await captureNonTrialPairRollback(
          stateDir,
          [...pendingState, ...pendingAgents].map((entry) => ({
            path: entry.path,
            engine: "sqlite" as const,
          })),
        )
      : undefined;
  let result: Awaited<ReturnType<typeof backupDoctorMigrationDatabases>>;
  try {
    result = await backupDoctorMigrationDatabases({ ...params, versionMigrationsOnly: true });
    const migrations = result.versionMigrations;
    if (!migrations?.length) {
      completeNonTrialPairRollback(pairRollback, doctorMigrationLog);
      await prepareUpdateAgentAdditiveSchemas(params, result.changes);
      return result;
    }
    const stateMigrations = migrations.filter((entry) => entry.kind === "state");
    const agentMigrations = migrations.filter((entry) => entry.kind === "agent");
    const capture = result.postgresGenerations
      ? createUpdateDoctorDatabaseWriteCapture(result.postgresGenerations, {
          env: params.env,
          signal: resolveSqliteInspectionSignal() ?? new AbortController().signal,
          assertCurrent() {
            const maintenance = getOpenClawDatabaseMaintenanceScope();
            if (!maintenance?.ownsSchemaMaintenance) {
              throw new Error("PostgreSQL version migration lost schema maintenance custody.");
            }
            maintenance.assertAdmission();
          },
          warn: (message) => result.warnings.push(message),
        })
      : undefined;
    const runMigration = <T>(operation: () => T): T =>
      capture ? capture.run(operation) : operation();
    // Acquiring an agent lease opens shared state and writes lease/registry rows.
    // Finish state-only scoped migrations before that broader maintenance begins.
    for (const migration of stateMigrations) {
      if (isStatePostgres()) {
        await runMigration(() =>
          openOpenClawStateDatabaseForDoctor({
            path: migration.path,
            env: params.env,
            clientCredentialMigrationFromVersion: migration.foundVersion,
          }),
        );
        result.changes.push(
          `Upgraded PostgreSQL state schema: v${migration.foundVersion} -> v${migration.supportedVersion}.`,
        );
        continue;
      }
      const migrated = await repairDoctorStateSchemaAsync(
        {
          path: migration.path,
          env: params.env,
          integrityCheck: params.check ?? "quick",
        },
        "version",
      );
      if (migrated.warnings.length > 0) {
        throw new Error(migrated.warnings.join("\n"), { cause: migrated.failure });
      }
      result.changes.push(...migrated.changes);
    }
    if (agentMigrations.length > 0) {
      // Version publication can leave earlier additive repairs pending.
      await prepareSharedStateForAgentMaintenance(params, result.changes);
      await withAgentDatabaseMaintenanceLease(
        {
          env: params.env,
          processBound: true,
          schemaPolicy: isStatePostgres() ? "existing" : undefined,
        },
        async (lease) => {
          for (const migration of agentMigrations) {
            const target = params.agentDatabaseTargets?.find(({ path }) => path === migration.path);
            if (!target) {
              throw new Error(`Missing discovered agent migration target: ${migration.path}`);
            }
            const database = openNodeSqliteDatabase(target.path);
            try {
              if (agentEngineInput()) {
                lease.assertOwned();
                runMigration(() =>
                  withEngineStoreAdmission(() => {
                    const engine = openAgentEngineStore(
                      database,
                      target.agentId,
                      target.path,
                      true,
                    );
                    if (engine !== database) {
                      engine.close();
                    }
                  }),
                );
              } else {
                // Version-only preparation has no asynchronous integrity steps.
                await runUpdateSqliteMigrationAsync(database, target.path, () => {
                  lease.assertOwned();
                  try {
                    return runSqliteIntegrityOperationSync(
                      ensureOpenClawAgentDatabaseSchemaSteps(database, {
                        agentId: target.agentId,
                        path: target.path,
                        env: params.env,
                        versionMigrationOnly: true,
                        integrityCheck: params.check ?? "quick",
                        onMigrationWarning: (warning) => result.warnings.push(warning),
                      }),
                    );
                  } catch (error) {
                    // Backup kept the live full verification for a committed step only.
                    revokeSqliteDatabaseAdmissions(database);
                    throw error;
                  }
                });
              }
            } finally {
              database.close();
            }
            result.changes.push(
              `Upgraded agent database schema in ${target.path}: v${migration.foundVersion} -> v${migration.supportedVersion}.`,
            );
          }
        },
      );
    }
    completeNonTrialPairRollback(pairRollback, doctorMigrationLog);
  } catch (migrationError) {
    if (pairRollback) {
      try {
        const restored = await restoreNonTrialPairRollback(
          stateDir,
          doctorMigrationLog,
          pairRollback,
        );
        if (!restored) {
          throw new Error("Rollback manifest was absent.", { cause: migrationError });
        }
      } catch (restoreError) {
        throw formatPairRollbackFailure(migrationError, restoreError);
      }
    }
    throw migrationError;
  }
  // Recovery of these images ends here. Later repairs retain their own owner
  // transactions and preserving backups, just as on a same-version Doctor run.
  try {
    completeDoctorMigrationBackups(params.env, params.databasePaths, true);
  } catch (error) {
    result.warnings.push(
      `Could not mark committed schema migration backups complete: ${formatErrorMessage(error)}`,
    );
  }
  // Scoped version backups settle before ordinary schema repair changes siblings.
  // Finish these writes before session readers enter; admission needs no exclusion.
  await prepareUpdateAgentAdditiveSchemas(params, result.changes);
  return result;
}
