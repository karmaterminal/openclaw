import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import {
  captureOpenClawMigrationWitness,
  assertOpenClawMigrationWitnessPreserved,
} from "../state/openclaw-migration-witness.js";
import { stateApprovalProfileMigration } from "../state/openclaw-state-db-schema-v41-approval-profile.js";
import { stateWorkerLossRecoveryMigration } from "../state/openclaw-state-db-schema-v42-worker-loss-recovery.js";
import {
  getOpenClawStatePredecessorSchema,
  getOpenClawStateRuntimeSchema,
} from "../state/openclaw-state-schema-runtime.js";

it("rejects loss of preexisting v40 provisioning source during v40 to v42 witness comparison", () => {
  using db = new DatabaseSync(":memory:");
  db.exec(
    getOpenClawStateRuntimeSchema(
      { includeVersionLazyAdditiveTables: false, includeAgentDeletionJournal: false },
      getOpenClawStatePredecessorSchema(40),
    ),
  );
  db.exec(`PRAGMA user_version=40;
    INSERT INTO schema_meta(meta_key,role,schema_version,created_at,updated_at) VALUES('primary','global',40,1,1);
    INSERT INTO config_machine_state(state_key,value_json,updated_at_ms) VALUES('state.schema.contentVersion','40',1);
    INSERT INTO worker_environments(environment_id,provider_id,profile_id,profile_snapshot_json,provision_operation_id,state,created_at_ms,updated_at_ms,state_changed_at_ms,provision_source_json)
      VALUES('env','p','profile','{}','op','ready',1,1,1,'{"kind":"unavailable"}');`);
  const original = captureOpenClawMigrationWitness(db, { role: "global" });
  stateApprovalProfileMigration.migrate(db, 40);
  stateWorkerLossRecoveryMigration.migrate(db, 40);
  db.exec(`PRAGMA user_version=42;
    UPDATE schema_meta SET schema_version=42;
    UPDATE config_machine_state SET value_json='42' WHERE state_key='state.schema.contentVersion';`);
  const verify = () =>
    assertOpenClawMigrationWitnessPreserved(
      original,
      captureOpenClawMigrationWitness(db, { role: "global" }),
    );
  expect(verify).not.toThrow();
  db.exec("UPDATE worker_environments SET profile_id='corrupted'");
  expect(verify).toThrow(/changed or lost/);
  db.exec("UPDATE worker_environments SET profile_id='profile', provision_source_json=NULL");
  expect(verify).toThrow(/changed or lost/);
});
