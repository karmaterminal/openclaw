import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { ensureContinuationCustodySchema } from "../auto-reply/continuation/custody/custody-store.worker.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import {
  invalidateSqliteDatabaseGuards,
  peekSqliteDatabaseAdmissionRecordForPath,
  revokeSqliteDatabaseAdmissionsForPath,
} from "../infra/sqlite-database-admission.js";
import {
  invalidateSqliteDatabaseGuard,
  isSqliteDatabaseGuardedFactValue,
} from "../infra/sqlite-database-guard.js";
import * as readOnlyWorker from "../infra/sqlite-readonly-worker.js";
import {
  findStartupMaintenanceRequiredError,
  StartupMaintenanceRequiredError,
} from "../infra/startup-maintenance-required.js";
import {
  admitContinuationCustodyRoot,
  assertContinuationCustodyStoresAdmissible,
  awaitContinuationCustodyAdmission,
  closeContinuationCustodyAdmission,
} from "./continuation-custody-admission.js";
import {
  CONTINUATION_CUSTODY_ROSTER_KEY,
  evaluateContinuationCustodyPresence,
  readContinuationCustodyRoster,
} from "./continuation-custody-presence.js";
import {
  adoptWithW1,
  createCustodyGateRoot,
  startCustodyReaderWorker,
  type CustodyGateRoot,
  type CustodyReaderWorker,
} from "./continuation-custody.gate.test-support.js";
import { claimContinuationEffectOperation } from "./continuation-effect-ledger.js";
import { installContinuationEngineGate } from "./continuation-engine-gate.js";
import { recordInterruptedObligationWithDimensions } from "./continuation-lineage-adoption.js";
import { settleAdoptedContinuationTurnOnFinish } from "./continuation-settlement-boot.js";
import { openOpenClawAgentDatabase } from "./openclaw-agent-db.js";
import * as stateReadonly from "./openclaw-state-db-readonly.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";

const sqlite = { effectiveEngines: resolveDatabaseFamilyEngines({}) };
const postgresState = {
  effectiveEngines: resolveDatabaseFamilyEngines({
    database: { families: { state: { engine: "postgres" } } },
  }),
};

const roots: CustodyGateRoot[] = [];
const readers: CustodyReaderWorker[] = [];
afterEach(async () => {
  for (const reader of readers.splice(0)) {
    await reader.close();
  }
  installContinuationEngineGate(sqlite);
  for (const root of roots.splice(0)) {
    root.close();
  }
});

/**
 * Records custody through the real writers on an ungated, all-SQLite admission, then gates the
 * process as a PostgreSQL state family would (design §16.5, SQLite agent stores under PostgreSQL
 * state) and returns the root for the gated admission under test. Ending the ungated admission
 * end-bumps and revokes every record, so the gated admission starts from no current fact, as a new
 * process does.
 */
async function recordThenGate(
  agentIds: readonly string[],
  record: (root: CustodyGateRoot) => void,
  options: { stateRoot?: string } = {},
) {
  const root = createCustodyGateRoot(agentIds, options);
  roots.push(root);
  await root.admit();
  record(root);
  closeContinuationCustodyAdmission();
  invalidateSqliteDatabaseGuards("owner-lost");
  for (const location of [
    root.stateDbPath,
    ...agentIds.map((agentId) => root.store(agentId).path),
  ]) {
    revokeSqliteDatabaseAdmissionsForPath(location);
  }
  installContinuationEngineGate(postgresState);
  return root;
}

function claimTurn(db: DatabaseSync, turnRunId: string) {
  return claimContinuationEffectOperation(db, {
    turnRunId,
    entryIds: [`${turnRunId}-entry`],
    rootEntryIds: [`${turnRunId}-entry`],
    effectKind: "tool",
    conflictScopeKey: `gated:${turnRunId}`,
    payloadDigestSha256: "0".repeat(64),
    payloadJson: "{}",
    now: Date.now(),
  });
}

async function refusal(root: CustodyGateRoot) {
  try {
    await admitContinuationCustodyRoot({ env: root.env });
  } catch (error) {
    return findStartupMaintenanceRequiredError(error);
  }
  return undefined;
}

function rowsDigest(db: DatabaseSync) {
  return JSON.stringify([
    db.prepare("SELECT * FROM agent_delivery_adoptions ORDER BY entry_id").all(),
    db.prepare("SELECT * FROM agent_turn_effect_inventory ORDER BY turn_run_id").all(),
    db.prepare("SELECT * FROM agent_interrupted_obligations ORDER BY entry_id").all(),
  ]);
}

function queueContinuationRecord(env: NodeJS.ProcessEnv) {
  // SAFETY: the gated-proof controls keep SQLite stores under a gated flag (design §16.5 row 3).
  const db = openOpenClawStateDatabase({ env }).db as DatabaseSync;
  ensureContinuationCustodySchema(db);
  const now = Date.now();
  db.prepare(
    `INSERT INTO continuation_records(
      record_id, kind, owner_session_key, revision, status, created_at, updated_at, state_json
    ) VALUES ('rec-1', 'delegate', 'agent:a:main', 0, 'queued', ?, ?, '{}')`,
  ).run(now, now);
}

describe("gated startup proof (design §16.2, D15)", () => {
  it.each([
    [
      "an open adoption",
      (root: CustodyGateRoot) =>
        adoptWithW1(root.store("a").db, {
          agentId: "a",
          sessionKey: "agent:a:main",
          turnRunId: "turn-k",
          entryId: "e1",
        }),
      "agent_delivery_adoptions 1",
    ],
    [
      "unsealed inventory",
      (root: CustodyGateRoot) => {
        expect(claimTurn(root.store("a").db, "turn-k").admitted).toBe(true);
      },
      "agent_turn_effect_inventory 1",
    ],
    [
      "an open_interrupted obligation",
      (root: CustodyGateRoot) => {
        const db = root.store("a").db;
        adoptWithW1(db, {
          agentId: "a",
          sessionKey: "agent:a:main",
          turnRunId: "turn-k",
          entryId: "e1",
        });
        recordInterruptedObligationWithDimensions(db, {
          entryId: "e1",
          sourceRecordId: null,
          originSummaryJson: "{}",
          turnRunId: "turn-k",
          agentId: "a",
          sessionKey: "agent:a:main",
          ownerLineageId: "lin-1",
          recoveryPrincipalId: null,
          authorityEpoch: 1,
          lastProvenStage: "adopted_staged",
          knownEffectsJson: "{}",
          dimensions: ["model_dispatch"],
          now: Date.now(),
        });
      },
      "agent_interrupted_obligations 1",
    ],
    [
      "a queued continuation record",
      (root: CustodyGateRoot) => queueContinuationRecord(root.env),
      "continuation_records 1",
    ],
  ])(
    "N23: %s refuses startup with continuation-open-work, naming the relation and count",
    async (_kind, record, named) => {
      const root = await recordThenGate(["a"], record);
      const refused = await refusal(root);
      expect(refused).toBeInstanceOf(StartupMaintenanceRequiredError);
      expect(refused?.kind).toBe("continuation-open-work");
      expect(refused?.message).toContain(named);
    },
  );

  it("N17: recorded open work refuses startup and changes no row", async () => {
    let before = "";
    const root = await recordThenGate(["a"], (r) => {
      adoptWithW1(r.store("a").db, {
        agentId: "a",
        sessionKey: "agent:a:main",
        turnRunId: "turn-k",
        entryId: "e1",
      });
      before = rowsDigest(r.store("a").db);
    });
    expect((await refusal(root))?.kind).toBe("continuation-open-work");
    expect(rowsDigest(root.store("a").db)).toBe(before);
  });

  it("N17 (history only): a terminal adoption admits, K is PRESENT and every other key ABSENT", async () => {
    const root = await recordThenGate(["a"], (r) => {
      const db = r.store("a").db;
      adoptWithW1(db, {
        agentId: "a",
        sessionKey: "agent:a:main",
        turnRunId: "turn-k",
        entryId: "e1",
      });
      settleAdoptedContinuationTurnOnFinish(db, { turnRunId: "turn-k", runTerminal: true });
    });
    const admission = await admitContinuationCustodyRoot({ env: root.env });
    expect(admission?.published).toBe(true);
    expect(evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env })).toEqual({
      verdict: "present",
      agentId: "a",
    });
    expect(evaluateContinuationCustodyPresence({ turnRunId: "turn-other", env: root.env })).toEqual(
      { verdict: "absent" },
    );
    expect(
      evaluateContinuationCustodyPresence({
        agentId: "a",
        sessionKey: "agent:a:main",
        env: root.env,
      }),
    ).toEqual({ verdict: "absent" });
  });

  it("N30: a store whose third classified relation cannot be read publishes nothing", async () => {
    const root = await recordThenGate(["a"], (r) => {
      const db = r.store("a").db;
      adoptWithW1(db, {
        agentId: "a",
        sessionKey: "agent:a:main",
        turnRunId: "turn-k",
        entryId: "e1",
      });
      settleAdoptedContinuationTurnOnFinish(db, { turnRunId: "turn-k", runTerminal: true });
    });
    const a = root.store("a");
    const raw = new DatabaseSync(a.path);
    try {
      raw.exec("PRAGMA foreign_keys = OFF");
      raw.exec("DROP TABLE agent_effect_operation_entries");
      raw.exec(
        "CREATE VIEW agent_effect_operation_entries AS SELECT * FROM continuation_custody_missing_relation",
      );
    } finally {
      raw.close();
    }
    const admission = await admitContinuationCustodyRoot({ env: root.env });
    expect(admission?.unloaded).toEqual([a.path]);
    expect(
      evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env }),
    ).toMatchObject({ verdict: "unknown", reason: "not_loaded" });
    expect(
      evaluateContinuationCustodyPresence({ turnRunId: "turn-other", env: root.env }),
    ).toMatchObject({ verdict: "unknown", reason: "not_loaded" });
  });

  it("N32: a configured, non-default agent whose store holds open work refuses startup", async () => {
    const stateRoot = fs.mkdtempSync(
      path.join(path.resolve(process.env.TMPDIR ?? "/tmp"), "custody-n32-"),
    );
    fs.writeFileSync(
      path.join(stateRoot, "openclaw.json"),
      JSON.stringify({ agents: { list: [{ id: "main", default: true }, { id: "b" }] } }),
    );
    const root = await recordThenGate(
      ["main", "b"],
      (r) =>
        adoptWithW1(r.store("b").db, {
          agentId: "b",
          sessionKey: "agent:b:main",
          turnRunId: "turn-k",
          entryId: "e1",
        }),
      { stateRoot },
    );
    const refused = await refusal(root);
    expect(refused?.kind).toBe("continuation-open-work");
    expect(refused?.message).toContain("agent b");
  });

  it("late admission: a deferred store with open work stays unadmitted and refuses its agent's preparation", async () => {
    const root = await recordThenGate(["a", "b"], (r) =>
      adoptWithW1(r.store("b").db, {
        agentId: "b",
        sessionKey: "agent:b:main",
        turnRunId: "turn-k",
        entryId: "e1",
      }),
    );
    const b = root.store("b");
    const admission = await admitContinuationCustodyRoot({
      env: root.env,
      deferStore: (location) => location === b.path,
    });
    expect(admission?.published).toBe(true);
    expect(await awaitContinuationCustodyAdmission({ env: root.env, locations: [b.path] })).toBe(
      false,
    );
    expect(() => assertContinuationCustodyStoresAdmissible([b.path])).toThrow(
      StartupMaintenanceRequiredError,
    );
    expect(
      evaluateContinuationCustodyPresence({ turnRunId: "turn-other", env: root.env }),
    ).toMatchObject({ verdict: "unknown", reason: "open_work_unadmitted", agentId: "b" });
  });

  it("runtime re-admission that finds open work publishes nothing and refuses open_work_unadmitted", async () => {
    const root = await recordThenGate(["a"], () => {});
    const a = root.store("a");
    const admission = await admitContinuationCustodyRoot({ env: root.env });
    expect(admission?.published).toBe(true);
    expect(evaluateContinuationCustodyPresence({ turnRunId: "turn-other", env: root.env })).toEqual(
      { verdict: "absent" },
    );
    const foreign = new DatabaseSync(a.path);
    try {
      foreign
        .prepare(
          `INSERT INTO agent_turn_effect_inventory(
            turn_run_id, next_invocation_seq, has_ended_unknown, sealed, expected_op_count, updated_at
          ) VALUES ('turn-k', 1, 0, 0, 0, ?)`,
        )
        .run(Date.now());
    } finally {
      foreign.close();
    }
    invalidateSqliteDatabaseGuard(
      peekSqliteDatabaseAdmissionRecordForPath(a.path)!,
      "connection-lost",
    );
    expect(await root.reload(a.path)).toBe(false);
    for (const turnRunId of ["turn-k", "turn-other"]) {
      expect(evaluateContinuationCustodyPresence({ turnRunId, env: root.env })).toMatchObject({
        verdict: "unknown",
        reason: "open_work_unadmitted",
      });
    }
  });

  it("N21 (admission): a store registered while the roster proof reads publishes no roster from the earlier read", async () => {
    const root = await recordThenGate(["a"], () => {});
    const started = createDeferred();
    const release = createDeferred();
    let armed = true;
    const read = stateReadonly.executeExistingOpenClawStateRead;
    const held = vi
      .spyOn(stateReadonly, "executeExistingOpenClawStateRead")
      .mockImplementation(async (...args) => {
        const reply = await read(...args);
        if (armed && args[1].type === "continuationCustodyProof.readRoster") {
          armed = false;
          started.resolve();
          await release.promise;
        }
        return reply;
      });
    onTestFinished(() => {
      release.resolve();
      held.mockRestore();
    });
    const admission = admitContinuationCustodyRoot({ env: root.env });
    await started.promise;
    openOpenClawAgentDatabase({ agentId: "c", env: root.env });
    release.resolve();
    expect((await admission)?.published).toBe(true);
    const value = peekSqliteDatabaseAdmissionRecordForPath(root.stateDbPath)?.facts.get(
      CONTINUATION_CUSTODY_ROSTER_KEY.name,
    )?.value;
    const roster = isSqliteDatabaseGuardedFactValue(value)
      ? readContinuationCustodyRoster(value.payload)
      : undefined;
    expect([...(roster?.agents.keys() ?? [])].toSorted()).toEqual(["a", "c"]);
  });

  it("N21 (guard): a store registered inside a reader's window, not yet loaded, refuses", async () => {
    const root = await recordThenGate(["a"], () => {});
    expect((await admitContinuationCustodyRoot({ env: root.env }))?.published).toBe(true);
    const a = root.store("a");
    const cHeld = createDeferred();
    const readOnly = readOnlyWorker.runSqliteReadOnlyOperation;
    const held = vi
      .spyOn(readOnlyWorker, "runSqliteReadOnlyOperation")
      .mockImplementation(async (...args) => {
        if (args[1].type === "continuationCustody.readStore" && args[0] !== a.path) {
          await cHeld.promise;
        }
        return await readOnly(...args);
      });
    onTestFinished(() => {
      cHeld.resolve();
      held.mockRestore();
    });
    const reader = startCustodyReaderWorker({
      hint: { turnRunId: "turn-k", env: root.env },
      pauseAfterLocations: [a.path],
    });
    readers.push(reader);
    await reader.paused();
    openOpenClawAgentDatabase({ agentId: "c", env: root.env });
    reader.resume();
    expect(await reader.verdict()).toMatchObject({
      verdict: "unknown",
      reason: "not_loaded",
      agentId: "c",
    });
  });
});
