import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  retireSqliteDatabaseAdmissionForPath,
  revokeSqliteDatabaseAdmissionsForPath,
} from "../infra/sqlite-database-admission.js";
import { evaluateContinuationCustodyPresence } from "./continuation-custody-presence.js";
import {
  adoptWithW1,
  createCustodyGateRoot,
  startCustodyReaderWorker,
  startCustodyWriterWorker,
  type CustodyGateRoot,
  type CustodyReaderWorker,
  type CustodyWriterWorker,
} from "./continuation-custody.gate.test-support.js";
import { claimContinuationEffectOperation } from "./continuation-effect-ledger.js";
import { rebindCarriedDeliveryAdoptionTurn } from "./continuation-lineage-adoption.js";

const roots: CustodyGateRoot[] = [];
const readers: CustodyReaderWorker[] = [];
const writers: CustodyWriterWorker[] = [];
afterEach(async () => {
  for (const reader of readers.splice(0)) {
    await reader.close();
  }
  for (const writer of writers.splice(0)) {
    await writer.close();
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
});
