import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.sqlite-entry.js";
import { resetSessionStore } from "../config/sessions/session-accessor.sqlite-reset.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import {
  retireSqliteDatabaseAdmissionForPath,
  revokeSqliteDatabaseAdmissionsForPath,
} from "../infra/sqlite-database-admission.js";
import * as readOnlyWorker from "../infra/sqlite-readonly-worker.js";
import {
  ContinuationCustodyWriteRefusedError,
  evaluateContinuationCustodyPresence,
} from "./continuation-custody-presence.js";
import {
  adoptWithW1,
  createCustodyGateRoot,
  parkWriterForCustodyCheck,
  type ParkedCustodyCheck,
  startCustodyReaderWorker,
  startCustodyWriterWorker,
  type CustodyGateRoot,
  type CustodyReaderWorker,
  type CustodyWriterWorker,
} from "./continuation-custody.gate.test-support.js";
import { claimContinuationEffectOperation } from "./continuation-effect-ledger.js";
import { installContinuationEngineGate } from "./continuation-engine-gate.js";
import {
  rebindCarriedDeliveryAdoptionTurn,
  recordInterruptedObligationWithDimensions,
} from "./continuation-lineage-adoption.js";
import { reelectInterruptedObligation } from "./continuation-owner-decisions.js";
import {
  runAgentContinuationCustodyBoot,
  sealContinuationTurnInventory,
  settleAdoptedContinuationTurnOnFinish,
} from "./continuation-settlement-boot.js";

const roots: CustodyGateRoot[] = [];
const readers: CustodyReaderWorker[] = [];
const writers: CustodyWriterWorker[] = [];
const parked: ParkedCustodyCheck[] = [];
afterEach(async () => {
  installContinuationEngineGate({ effectiveEngines: resolveDatabaseFamilyEngines({}) });
  for (const reader of readers.splice(0)) {
    await reader.close();
  }
  for (const writer of writers.splice(0)) {
    await writer.close();
  }
  for (const check of parked.splice(0)) {
    await check.close();
  }
  for (const root of roots.splice(0)) {
    root.close();
  }
});

async function gateRoot(agentIds: readonly string[]) {
  const root = createCustodyGateRoot(agentIds);
  roots.push(root);
  await root.admit();
  return root;
}

function startReader(params: Parameters<typeof startCustodyReaderWorker>[0]) {
  const started = startCustodyReaderWorker(params);
  readers.push(started);
  return started;
}

function startWriter(params: Parameters<typeof startCustodyWriterWorker>[0]) {
  const started = startCustodyWriterWorker(params);
  writers.push(started);
  return started;
}

function claimTurnWithW3(db: DatabaseSync, turnRunId: string) {
  return claimContinuationEffectOperation(db, {
    turnRunId,
    entryIds: [`${turnRunId}-entry`],
    rootEntryIds: [`${turnRunId}-entry`],
    effectKind: "tool",
    conflictScopeKey: `gate:${turnRunId}`,
    payloadDigestSha256: "0".repeat(64),
    payloadJson: "{}",
    now: Date.now(),
  });
}

describe("custody gate (design v6 §11.1)", () => {
  it("G2a: a B→A move inside the reader window refuses from a retry that finds K in A", async () => {
    const root = await gateRoot(["a", "b"]);
    const a = root.store("a");
    const b = root.store("b");
    adoptWithW1(b.db, {
      agentId: "b",
      sessionKey: "agent:b:main",
      turnRunId: "turn-k",
      entryId: "entry-b",
    });
    expect(evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env })).toEqual({
      verdict: "present",
      agentId: "b",
    });
    const worker = startReader({
      hint: { turnRunId: "turn-k", env: root.env },
      pauseAfterLocations: [a.path],
    });
    await worker.paused();
    claimTurnWithW3(a.db, "turn-k");
    rebindCarriedDeliveryAdoptionTurn(b.db, {
      entryId: "entry-b",
      turnRunId: "turn-k-prime",
      now: Date.now(),
    });
    expect(evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env })).toEqual({
      verdict: "present",
      agentId: "a",
    });
    worker.resume();
    expect(await worker.verdict()).toEqual({ verdict: "present", agentId: "a" });
  });

  it("G4a: a revocation inside the window (no epoch move) refuses on the current cell", async () => {
    const root = await gateRoot(["a", "b"]);
    const a = root.store("a");
    const worker = startReader({
      hint: { turnRunId: "turn-k", env: root.env },
      pauseAfterLocations: [a.path],
    });
    await worker.paused();
    revokeSqliteDatabaseAdmissionsForPath(a.path);
    const other = new DatabaseSync(a.path);
    try {
      other
        .prepare(
          `INSERT INTO agent_turn_effect_inventory(
            turn_run_id, next_invocation_seq, has_ended_unknown, sealed, expected_op_count, updated_at
          ) VALUES ('turn-k', 1, 0, 0, 0, ?)`,
        )
        .run(Date.now());
    } finally {
      other.close();
    }
    worker.resume();
    expect(await worker.verdict()).toMatchObject({ verdict: "unknown", reason: "not_loaded" });
  });

  it("G4c: a retired record whose replacement holds K refuses on the incarnation", async () => {
    const root = await gateRoot(["a", "b"]);
    const a = root.store("a");
    const replacementPath = path.join(root.stateRoot, "replacement.sqlite");
    a.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    fs.copyFileSync(a.path, replacementPath);
    const replacement = new DatabaseSync(replacementPath);
    try {
      replacement
        .prepare(
          `INSERT INTO agent_turn_effect_inventory(
            turn_run_id, next_invocation_seq, has_ended_unknown, sealed, expected_op_count, updated_at
          ) VALUES ('turn-k', 1, 0, 0, 0, ?)`,
        )
        .run(Date.now());
    } finally {
      replacement.close();
    }
    const worker = startReader({
      hint: { turnRunId: "turn-k", env: root.env },
      pauseAfterLocations: [a.path],
    });
    await worker.paused();
    a.db.close();
    retireSqliteDatabaseAdmissionForPath(a.path);
    fs.renameSync(replacementPath, a.path);
    await root.reload(a.path);
    worker.resume();
    expect(await worker.verdict()).toMatchObject({ verdict: "unknown", reason: "not_loaded" });
  });

  it("G4d: a writer paused after A1 on another thread refuses with writer_in_flight", async () => {
    const root = await gateRoot(["a", "b"]);
    const a = root.store("a");
    const worker = startReader({
      hint: { turnRunId: "turn-k", env: root.env },
      pauseAfterLocations: [a.path],
    });
    await worker.paused();
    const writer = startWriter({ root, agentId: "a", turnRunId: "turn-k", pause: true });
    await Promise.race([
      writer.paused(),
      writer.done().then((result) => {
        throw new Error(`writer finished before pausing: ${JSON.stringify(result)}`);
      }),
    ]);
    expect(
      evaluateContinuationCustodyPresence({ turnRunId: "turn-other", env: root.env }),
    ).toMatchObject({
      verdict: "unknown",
      reason: "writer_in_flight",
    });
    worker.resume();
    expect(await worker.verdict()).toMatchObject({
      verdict: "unknown",
      reason: "writer_in_flight",
    });
    writer.resume();
    expect(await writer.done()).toEqual({ ok: true });
  });

  it("G4b: a worker writer's A3 end-bumps without publication and the reader refuses stale_epoch", async () => {
    const root = await gateRoot(["a", "b"]);
    const a = root.store("a");
    const reloadHeld = createDeferred();
    const readOnly = readOnlyWorker.runSqliteReadOnlyOperation;
    const heldReads = vi
      .spyOn(readOnlyWorker, "runSqliteReadOnlyOperation")
      .mockImplementation(async (...args) => {
        if (args[1].type === "continuationCustody.readStore") {
          await reloadHeld.promise;
        }
        return await readOnly(...args);
      });
    onTestFinished(() => {
      reloadHeld.resolve();
      heldReads.mockRestore();
    });
    const writer = startWriter({
      root,
      agentId: "a",
      turnRunId: "turn-k",
      pause: false,
      pauseBeforeWrite: true,
    });
    await writer.paused();
    const worker = startReader({
      hint: { turnRunId: "turn-k", env: root.env },
      pauseAfterLocations: [a.path],
    });
    await worker.paused();
    writer.resume();
    expect(await writer.done()).toEqual({ ok: true });
    worker.resume();
    expect(await worker.verdict()).toMatchObject({ verdict: "unknown", reason: "stale_epoch" });
    reloadHeld.resolve();
    await root.reload(a.path);
    expect(evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env })).toEqual({
      verdict: "present",
      agentId: "a",
    });
  });

  it("G2b: worker writers move K from B to A inside the window; the reader refuses from a retry", async () => {
    const root = await gateRoot(["a", "b"]);
    const a = root.store("a");
    const b = root.store("b");
    adoptWithW1(b.db, {
      agentId: "b",
      sessionKey: "agent:b:main",
      turnRunId: "turn-k",
      entryId: "entry-b",
    });
    const worker = startReader({
      hint: { turnRunId: "turn-k", env: root.env },
      pauseAfterLocations: [a.path],
    });
    await worker.paused();
    const addToA = startWriter({ root, agentId: "a", turnRunId: "turn-k", pause: false });
    expect(await addToA.done()).toEqual({ ok: true });
    const removeFromB = startWriter({
      root,
      agentId: "b",
      turnRunId: "turn-k-prime",
      pause: false,
      rebindEntryId: "entry-b",
    });
    expect(await removeFromB.done()).toEqual({ ok: true });
    expect(await root.reload(a.path)).toBe(true);
    expect(await root.reload(b.path)).toBe(true);
    worker.resume();
    expect(await worker.verdict()).toEqual({ verdict: "present", agentId: "a" });
  });

  it("G3: a store registered and given K inside the window refuses from a retry over the new roster", async () => {
    const root = await gateRoot(["a"]);
    const a = root.store("a");
    const worker = startReader({
      hint: { turnRunId: "turn-k", env: root.env },
      pauseAfterLocations: [a.path],
    });
    await worker.paused();
    const c = root.store("c");
    claimTurnWithW3(c.db, "turn-k");
    expect(await root.reloadRoster()).toBe(true);
    expect(await root.reload(c.path)).toBe(true);
    worker.resume();
    expect(await worker.verdict()).toEqual({ verdict: "present", agentId: "c" });
  });

  async function parkedCheck(hint: Parameters<typeof parkWriterForCustodyCheck>[0]) {
    const check = parkWriterForCustodyCheck(hint);
    parked.push(check);
    await check.ready();
    return check;
  }

  it("G1 W1: a reader on another thread never reads ABSENT inside the adoption commit", async () => {
    const root = await gateRoot(["a"]);
    const a = root.store("a");
    const check = await parkedCheck({ turnRunId: "turn-k", env: root.env });
    check.install(a.db, "AFTER INSERT ON main.agent_delivery_adoptions");
    adoptWithW1(a.db, {
      agentId: "a",
      sessionKey: "agent:a:main",
      turnRunId: "turn-k",
      entryId: "e1",
    });
    expect(await check.result()).toMatchObject({ verdict: "unknown", reason: "writer_in_flight" });
    expect(
      evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env }).verdict,
    ).toBe("present");
  });

  it("G1 W2: a reader never reads ABSENT for the new turn inside the carried rebind", async () => {
    const root = await gateRoot(["a"]);
    const a = root.store("a");
    adoptWithW1(a.db, {
      agentId: "a",
      sessionKey: "agent:a:main",
      turnRunId: "turn-k",
      entryId: "e1",
    });
    const check = await parkedCheck({ turnRunId: "turn-k2", env: root.env });
    check.install(a.db, "AFTER UPDATE ON main.agent_delivery_adoptions");
    rebindCarriedDeliveryAdoptionTurn(a.db, {
      entryId: "e1",
      turnRunId: "turn-k2",
      now: Date.now(),
    });
    expect(await check.result()).toMatchObject({ verdict: "unknown", reason: "writer_in_flight" });
    expect(
      evaluateContinuationCustodyPresence({ turnRunId: "turn-k2", env: root.env }).verdict,
    ).toBe("present");
    expect(
      evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env }).verdict,
    ).toBe("absent");
  });

  it("G1 W3: a reader never reads ABSENT inside the effect claim", async () => {
    const root = await gateRoot(["a"]);
    const a = root.store("a");
    const check = await parkedCheck({ turnRunId: "turn-k", env: root.env });
    check.install(a.db, "AFTER INSERT ON main.agent_turn_effect_inventory");
    claimTurnWithW3(a.db, "turn-k");
    expect(await check.result()).toMatchObject({ verdict: "unknown", reason: "writer_in_flight" });
    expect(
      evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env }).verdict,
    ).toBe("present");
  });

  it("G1 W4: a reader never reads ABSENT for the fresh executor inside the boot rebind", async () => {
    const root = await gateRoot(["a"]);
    const a = root.store("a");
    adoptWithW1(a.db, {
      agentId: "a",
      sessionKey: "agent:a:main",
      turnRunId: "turn-k",
      entryId: "e1",
    });
    const check = await parkedCheck({ turnRunId: "turn-fresh", env: root.env });
    check.install(a.db, "AFTER UPDATE ON main.agent_delivery_adoptions");
    runAgentContinuationCustodyBoot(a.db, {
      currentBootEpoch: 2,
      createFreshTurnRunId: () => "turn-fresh",
      hasRunTerminalMarker: () => false,
    });
    expect(await check.result()).toMatchObject({ verdict: "unknown", reason: "writer_in_flight" });
    expect(
      evaluateContinuationCustodyPresence({ turnRunId: "turn-fresh", env: root.env }).verdict,
    ).toBe("present");
  });

  it("G1 W8/W10: settlement keeps refusing inside the transaction and publishes the proven removal", async () => {
    const root = await gateRoot(["a"]);
    const a = root.store("a");
    adoptWithW1(a.db, {
      agentId: "a",
      sessionKey: "agent:a:main",
      turnRunId: "turn-k",
      entryId: "e1",
    });
    const hint = { agentId: "a", sessionKey: "agent:a:main", env: root.env };
    const check = await parkedCheck(hint);
    check.install(a.db, "AFTER UPDATE ON main.agent_delivery_adoptions");
    settleAdoptedContinuationTurnOnFinish(a.db, { turnRunId: "turn-k", runTerminal: true });
    expect(await check.result()).toEqual({ verdict: "present", agentId: "a" });
    expect(evaluateContinuationCustodyPresence(hint).verdict).toBe("absent");
    expect(
      evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env }).verdict,
    ).toBe("present");
  });

  it("G1 W5: an interruption keeps refusing inside its transaction and publishes the proven removal", async () => {
    const root = await gateRoot(["a"]);
    const a = root.store("a");
    adoptWithW1(a.db, {
      agentId: "a",
      sessionKey: "agent:a:main",
      turnRunId: "turn-k",
      entryId: "e1",
    });
    const hint = { agentId: "a", sessionKey: "agent:a:main", env: root.env };
    const check = await parkedCheck(hint);
    check.install(a.db, "AFTER UPDATE ON main.agent_delivery_adoptions");
    recordInterruptedObligationWithDimensions(a.db, {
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
    expect(await check.result()).toEqual({ verdict: "present", agentId: "a" });
    expect(evaluateContinuationCustodyPresence(hint).verdict).toBe("absent");
    expect(
      evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env }).verdict,
    ).toBe("present");
  });

  it("G1 W5 nested in W8: a non-terminal settlement interrupts inside its transaction and publishes after commit", async () => {
    const root = await gateRoot(["a"]);
    const a = root.store("a");
    adoptWithW1(a.db, {
      agentId: "a",
      sessionKey: "agent:a:main",
      turnRunId: "turn-k",
      entryId: "e1",
    });
    const hint = { agentId: "a", sessionKey: "agent:a:main", env: root.env };
    const check = await parkedCheck(hint);
    check.install(a.db, "AFTER UPDATE ON main.agent_delivery_adoptions");
    settleAdoptedContinuationTurnOnFinish(a.db, { turnRunId: "turn-k", runTerminal: false });
    expect(await check.result()).toEqual({ verdict: "present", agentId: "a" });
    expect(evaluateContinuationCustodyPresence(hint).verdict).toBe("absent");
    expect(
      evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env }).verdict,
    ).toBe("present");
  });

  it("G1 W6 (host reset): a session reset keeps refusing inside its transaction and publishes the proven removal", async () => {
    const root = await gateRoot(["a"]);
    const a = root.store("a");
    const scope = { agentId: "a", storePath: a.path, sessionKey: "agent:a:reset", env: root.env };
    await replaceSessionEntry(scope, {
      sessionId: "reset-session",
      updatedAt: Date.now(),
      lifecycleRevision: "rev-1",
    });
    adoptWithW1(a.db, {
      agentId: "a",
      sessionKey: scope.sessionKey,
      turnRunId: "turn-k",
      entryId: "e1",
      existingSession: { sessionId: "reset-session", lifecycleRevision: "rev-1" },
    });
    const hint = { agentId: "a", sessionKey: scope.sessionKey, env: root.env };
    expect(evaluateContinuationCustodyPresence(hint)).toEqual({ verdict: "present", agentId: "a" });
    const check = await parkedCheck(hint);
    check.install(a.db, "AFTER UPDATE ON main.agent_delivery_adoptions");
    await resetSessionStore(scope);
    expect(await check.result()).toEqual({ verdict: "present", agentId: "a" });
    expect(
      a.db
        .prepare("SELECT dispatch_state FROM agent_delivery_adoptions WHERE entry_id = 'e1'")
        .get(),
    ).toEqual({ dispatch_state: "fenced_reset_rule_a" });
    expect(evaluateContinuationCustodyPresence(hint).verdict).toBe("absent");
    expect(
      evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env }).verdict,
    ).toBe("present");
  });

  it("G1 W7: an owner re-election keeps refusing inside its transaction and publishes the proven removal", async () => {
    const root = await gateRoot(["a"]);
    const a = root.store("a");
    adoptWithW1(a.db, {
      agentId: "a",
      sessionKey: "agent:a:main",
      turnRunId: "turn-k",
      entryId: "e1",
    });
    a.db
      .prepare(
        `INSERT INTO agent_interrupted_obligations(
          entry_id, origin_summary_json, turn_run_id, agent_id, session_key, owner_lineage_id,
          recovery_principal_id, authority_epoch, last_proven_stage, disposition, updated_at, created_at
        ) VALUES ('e1', '{}', 'turn-k', 'a', 'agent:a:main', 'lin-1', 'owner-1', 1, 'adopted_staged',
          'open_interrupted', ?, ?)`,
      )
      .run(Date.now(), Date.now());
    const hint = { agentId: "a", sessionKey: "agent:a:main", env: root.env };
    expect(evaluateContinuationCustodyPresence(hint)).toEqual({ verdict: "present", agentId: "a" });
    const check = await parkedCheck(hint);
    check.install(a.db, "AFTER UPDATE ON main.agent_delivery_adoptions");
    expect(
      reelectInterruptedObligation(a.db, {
        entryId: "e1",
        auth: { callerPrincipalId: "owner-1" },
        now: Date.now(),
      }),
    ).toMatchObject({ status: "re_elected" });
    expect(await check.result()).toEqual({ verdict: "present", agentId: "a" });
    expect(evaluateContinuationCustodyPresence(hint).verdict).toBe("absent");
    expect(
      evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env }).verdict,
    ).toBe("present");
  });

  it("G1 W9: the boot's terminal reconciliation keeps refusing inside its transaction and publishes the proven removal", async () => {
    const root = await gateRoot(["a"]);
    const a = root.store("a");
    adoptWithW1(a.db, {
      agentId: "a",
      sessionKey: "agent:a:main",
      turnRunId: "turn-k",
      entryId: "e1",
    });
    sealContinuationTurnInventory(a.db, {
      turnRunId: "turn-k",
      silentMembers: [{ entryId: "e1", rootEntryId: "e1" }],
      now: Date.now(),
    });
    const hint = { agentId: "a", sessionKey: "agent:a:main", env: root.env };
    expect(evaluateContinuationCustodyPresence(hint)).toEqual({ verdict: "present", agentId: "a" });
    const check = await parkedCheck(hint);
    check.install(a.db, "AFTER UPDATE ON main.agent_delivery_adoptions");
    const boot = runAgentContinuationCustodyBoot(a.db, {
      currentBootEpoch: 2,
      hasRunTerminalMarker: () => true,
    });
    expect(boot.reconciledEntries).toEqual([{ entryId: "e1", nextState: "sent_completed" }]);
    expect(await check.result()).toEqual({ verdict: "present", agentId: "a" });
    expect(evaluateContinuationCustodyPresence(hint).verdict).toBe("absent");
    expect(
      evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env }).verdict,
    ).toBe("present");
  });

  it("C4: a host removal never publishes over a worker addition that the host has not loaded", async () => {
    const root = await gateRoot(["a"]);
    const a = root.store("a");
    adoptWithW1(a.db, {
      agentId: "a",
      sessionKey: "agent:a:s2",
      turnRunId: "turn-s2",
      entryId: "e2",
    });
    const addition = startWriter({ root, agentId: "a", turnRunId: "turn-s1", pause: false });
    expect(await addition.done()).toEqual({ ok: true });
    settleAdoptedContinuationTurnOnFinish(a.db, { turnRunId: "turn-s2", runTerminal: true });
    expect(
      evaluateContinuationCustodyPresence({ turnRunId: "turn-s1", env: root.env }).verdict,
    ).not.toBe("absent");
    await root.reload(a.path);
    expect(
      evaluateContinuationCustodyPresence({ turnRunId: "turn-s1", env: root.env }).verdict,
    ).toBe("present");
  });

  it("N22: gated A0 refuses an ADD on a proven-absent store, end-bumps first, and lets a REMOVE run", async () => {
    const root = await gateRoot(["a", "b"]);
    const a = root.store("a");
    adoptWithW1(a.db, {
      agentId: "a",
      sessionKey: "agent:a:main",
      turnRunId: "turn-r",
      entryId: "e1",
    });
    const worker = startReader({
      hint: { turnRunId: "turn-k", env: root.env },
      pauseAfterLocations: [a.path],
    });
    await worker.paused();
    installContinuationEngineGate({
      effectiveEngines: resolveDatabaseFamilyEngines({
        database: { families: { state: { engine: "postgres" } } },
      }),
    });
    let refusal: unknown;
    try {
      claimTurnWithW3(a.db, "turn-k");
    } catch (error) {
      refusal = error;
    }
    worker.resume();
    expect(await worker.verdict()).toMatchObject({ verdict: "unknown", reason: "stale_epoch" });
    expect(refusal).toBeInstanceOf(ContinuationCustodyWriteRefusedError);
    expect(refusal).toMatchObject({ reason: "continuation_engine_gated" });
    expect(a.db.prepare("SELECT COUNT(*) AS count FROM agent_turn_effect_inventory").get()).toEqual(
      { count: 0 },
    );
    settleAdoptedContinuationTurnOnFinish(a.db, { turnRunId: "turn-r", runTerminal: true });
    expect(
      a.db
        .prepare("SELECT dispatch_state FROM agent_delivery_adoptions WHERE entry_id = 'e1'")
        .get(),
    ).not.toEqual({ dispatch_state: "not_sent" });
  });
});
