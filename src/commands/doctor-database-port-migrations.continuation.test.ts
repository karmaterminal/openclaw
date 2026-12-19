import { describe, expect, it } from "vitest";
import { ensureContinuationCustodySchema } from "../auto-reply/continuation/custody/custody-store.worker.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { Context, DatabasePortFamily } from "./doctor-database-port-context.js";
import { inspectDatabasePortSources } from "./doctor-database-port-migrations.js";

type Seed = "none" | "agent-inventory" | "agent-adoption" | "agent-obligation" | "state-record";

async function inspectWith(seed: Seed, family: DatabasePortFamily | undefined) {
  return withOpenClawTestState({ label: `port-continuation-${seed}` }, async (state) => {
    const stateDb = openOpenClawStateDatabase({ env: state.env });
    const agent = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    const now = Date.now();
    if (seed === "agent-inventory") {
      agent.db
        .prepare(
          `INSERT INTO agent_turn_effect_inventory(
            turn_run_id, next_invocation_seq, has_ended_unknown, sealed, expected_op_count, updated_at
          ) VALUES ('turn-open', 1, 0, 0, 0, ?)`,
        )
        .run(now);
    }
    if (seed === "agent-obligation") {
      agent.db
        .prepare(
          `INSERT INTO agent_interrupted_obligations(
            entry_id, source_record_id, origin_summary_json, turn_run_id, agent_id, session_key,
            owner_lineage_id, recovery_principal_id, authority_epoch, last_proven_stage,
            known_effects_json, disposition, created_at, updated_at
          ) VALUES ('entry-open', NULL, '{}', 'turn-open', 'main', 'agent:main:main', 'lin', NULL,
            1, 'dispatch_initiated', '{}', 'open_interrupted', ?, ?)`,
        )
        .run(now, now);
    }
    if (seed === "agent-adoption") {
      agent.db
        .prepare(
          `INSERT INTO agent_delivery_adoptions(
            entry_id, root_entry_id, source_record_id, origin_summary_json, adopted_turn_run_id,
            execution_turn_run_id, execution_turn_generation, execution_boot_epoch,
            adoption_fencing_generation, dispatch_attempt_seq, agent_id, session_key,
            owner_lineage_id, recovery_principal_id, authority_epoch, adopted_session_id,
            adopted_lifecycle_revision, adopted_recipient_epoch, dispatch_target_session_id,
            dispatch_target_lifecycle_revision, dispatch_target_recipient_epoch,
            transcript_event_seq, dispatch_state, adopted_at, updated_at
          ) VALUES ('entry-open', 'entry-open', NULL, '{}', 'turn-open', 'turn-open', 1, 1, 1, 0,
            'main', 'agent:main:main', 'lin', NULL, 1, 'sess', 'rev', NULL, 'sess', 'rev', NULL, NULL,
            'not_sent', ?, ?)`,
        )
        .run(now, now);
    }
    if (seed === "state-record") {
      ensureContinuationCustodySchema(stateDb.db);
      stateDb.db
        .prepare(
          `INSERT INTO continuation_records(
            record_id, kind, owner_session_key, revision, status, created_at, updated_at, state_json
          ) VALUES ('record-open', 'work', 'agent:main:main', 0, 'queued', ?, ?, '{}')`,
        )
        .run(now, now);
    }
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabaseForTest();
    const ctx: Context = {
      family,
      stateDir: state.stateDir,
      configPath: state.configPath,
      env: state.env,
      engineSelection: { effectiveEngines: resolveDatabaseFamilyEngines({}) },
      assertCurrent: () => {},
      phase: "preflight",
      target: state.stateDir,
      directory: state.stateDir,
      prepared: [],
    };
    return inspectDatabasePortSources(ctx, {}, "sqlite", "postgres").then(
      () => "allowed" as const,
      (error: unknown) => error,
    );
  });
}

describe("forward port refuses open continuation work in both families (S6)", () => {
  it.each([
    ["an unsealed inventory", "agent-inventory"],
    ["an open adoption", "agent-adoption"],
    ["an open interrupted obligation", "agent-obligation"],
    ["a queued continuation record", "state-record"],
  ] as const)("refuses a whole-installation port over %s", async (_label, seed) => {
    const error = await inspectWith(seed, undefined);
    expect(error).toMatchObject({ code: "OPEN_CONTINUATION_WORK" });
    expect(String(error)).toContain("start the Gateway on SQLite");
  });

  it("refuses a --family state port while an agent store staying on SQLite holds open work", async () => {
    expect(await inspectWith("agent-inventory", "state")).toMatchObject({
      code: "OPEN_CONTINUATION_WORK",
    });
  });

  it("refuses a --family agent port while the state store holds a queued record", async () => {
    expect(await inspectWith("state-record", "agent")).toMatchObject({
      code: "OPEN_CONTINUATION_WORK",
    });
  });

  it("allows a port with no open work, and a plugin-family port over open work", async () => {
    expect(await inspectWith("none", undefined)).toBe("allowed");
    expect(await inspectWith("agent-inventory", "workboard")).toBe("allowed");
  });
});
