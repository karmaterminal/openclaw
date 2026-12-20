import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { runContinuationCustodyBoot } from "../auto-reply/continuation/custody-boot.js";
import {
  peekSqliteDatabaseAdmissionRecordForPath,
  retireSqliteDatabaseAdmissionForPath,
  revokeSqliteDatabaseAdmissionsForPath,
} from "../infra/sqlite-database-admission.js";
import { invalidateSqliteDatabaseGuard } from "../infra/sqlite-database-guard.js";
import * as readOnlyWorker from "../infra/sqlite-readonly-worker.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  admitContinuationCustodyRoot,
  awaitContinuationCustodyAdmission,
} from "./continuation-custody-admission.js";
import {
  ContinuationCustodyWriteRefusedError,
  evaluateContinuationCustodyPresence,
} from "./continuation-custody-presence.js";
import {
  adoptWithW1,
  createCustodyGateRoot,
  parkWriterForCustodyCheck,
  startCustodyScriptedWorker,
  startCustodyWriterWorker,
  type CustodyGateRoot,
  type CustodyWriterWorker,
  type ParkedCustodyCheck,
} from "./continuation-custody.gate.test-support.js";
import {
  claimContinuationEffectOperation,
  computeEffectPayloadDigest,
} from "./continuation-effect-ledger.js";
import {
  allocateGatewayContinuationBootEpoch,
  beginContinuationBootFenceGate,
  waitForContinuationBootFenceReady,
} from "./continuation-settlement-boot.js";
import {
  claimActiveContinuationEffect,
  ContinuationEffectBlockedError,
  type ContinuationRouteHint,
} from "./continuation-turn-context.js";
import { closeOpenClawAgentDatabasesForTest } from "./openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "./openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";

const roots: CustodyGateRoot[] = [];
const scratch: string[] = [];
const parked: ParkedCustodyCheck[] = [];
const workers: CustodyWriterWorker[] = [];
afterEach(async () => {
  for (const check of parked.splice(0)) {
    await check.close();
  }
  for (const worker of workers.splice(0)) {
    await worker.close();
  }
  for (const root of roots.splice(0)) {
    root.close();
  }
  for (const dir of scratch.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function admittedRoot(agentIds: readonly string[]) {
  const root = createCustodyGateRoot(agentIds);
  roots.push(root);
  await root.admit();
  return root;
}

function claimTurn(db: DatabaseSync, turnRunId: string, entryId = `${turnRunId}-entry`) {
  return claimContinuationEffectOperation(db, {
    turnRunId,
    entryIds: [entryId],
    rootEntryIds: [entryId],
    effectKind: "tool",
    conflictScopeKey: `behaviour:${turnRunId}`,
    payloadDigestSha256: computeEffectPayloadDigest({ turnRunId }),
    payloadJson: "{}",
    now: Date.now(),
  });
}

/** The hinted no-context claim, the entry every guarded effect takes; returns the refusal detail. */
function hintedRefusal(hint: ContinuationRouteHint): string | undefined {
  try {
    claimActiveContinuationEffect({
      effectKind: "tool",
      conflictScopeKey: "tool:write",
      payload: { tool: "write" },
      routeHint: hint,
    });
  } catch (error) {
    if (error instanceof ContinuationEffectBlockedError) {
      return error.detail;
    }
    throw error;
  }
  return undefined;
}

function seedInventory(pathname: string, turnRunId: string) {
  const other = new DatabaseSync(pathname);
  try {
    other
      .prepare(
        `INSERT INTO agent_turn_effect_inventory(
          turn_run_id, next_invocation_seq, has_ended_unknown, sealed, expected_op_count, updated_at
        ) VALUES (?, 1, 0, 0, 0, ?)`,
      )
      .run(turnRunId, Date.now());
  } finally {
    other.close();
  }
}

function track(worker: CustodyWriterWorker) {
  workers.push(worker);
  return worker;
}

/** Polls the host's answer while a worker is parked; resolves true as soon as `seen` holds. */
async function observedWithin(seen: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (seen()) {
      return true;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  return seen();
}

/** Polls the host's answer until `settled` resolves; true as soon as `seen` holds. */
async function observedBefore(seen: () => boolean, settled: Promise<unknown>): Promise<boolean> {
  const state = { settled: false };
  void settled.then(() => {
    state.settled = true;
  });
  while (!state.settled) {
    if (seen()) {
      return true;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  return seen();
}

async function parkedCheck(hint: Parameters<typeof parkWriterForCustodyCheck>[0]) {
  const check = parkWriterForCustodyCheck(hint);
  parked.push(check);
  await check.ready();
  return check;
}

describe("custody behaviour controls: routing and coverage (design §11.2, §7.2)", () => {
  it("N1: with no agent hint, a turn adopted only in another agent's store refuses", async () => {
    const root = await admittedRoot(["a", "b"]);
    adoptWithW1(root.store("b").db, {
      agentId: "b",
      sessionKey: "agent:b:elsewhere",
      turnRunId: "turn-k",
      entryId: "e-b",
    });
    expect(hintedRefusal({ sessionKey: "agent:a:main", turnRunId: "turn-k", env: root.env })).toBe(
      "present",
    );
    expect(
      evaluateContinuationCustodyPresence({
        sessionKey: "agent:a:main",
        turnRunId: "turn-k",
        env: root.env,
      }),
    ).toEqual({ verdict: "present", agentId: "b" });
  });

  it("N1b: an unsealed inventory in another agent's store refuses the turn", async () => {
    const root = await admittedRoot(["a", "b"]);
    expect(claimTurn(root.store("b").db, "turn-k").admitted).toBe(true);
    expect(hintedRefusal({ sessionKey: "agent:a:main", turnRunId: "turn-k", env: root.env })).toBe(
      "present",
    );
  });

  it("N2: a hint naming another agent than its key refuses agent_disagreement, with or without custody", async () => {
    const root = await admittedRoot(["a", "b"]);
    const hint = { agentId: "b", sessionKey: "agent:a:main", env: root.env };
    expect(hintedRefusal(hint)).toBe("agent_disagreement");
    adoptWithW1(root.store("a").db, {
      agentId: "a",
      sessionKey: "agent:a:main",
      turnRunId: "turn-k",
      entryId: "e-a",
    });
    expect(hintedRefusal(hint)).toBe("agent_disagreement");
  });

  it("N3: an ACP spawn of agent B from a requester session that holds custody in A refuses", async () => {
    const root = await admittedRoot(["a", "b"]);
    adoptWithW1(root.store("a").db, {
      agentId: "a",
      sessionKey: "agent:a:main",
      turnRunId: "turn-k",
      entryId: "e-a",
    });
    expect(
      hintedRefusal({
        agentId: "b",
        sessionKey: "agent:a:main",
        sessionAgentId: "a",
        env: root.env,
      }),
    ).toBe("present");
  });

  it("N3b: the declared requester role with custody in neither store is allowed", async () => {
    const root = await admittedRoot(["a", "b"]);
    expect(
      hintedRefusal({
        agentId: "b",
        sessionKey: "agent:a:main",
        sessionAgentId: "a",
        env: root.env,
      }),
    ).toBeUndefined();
  });

  it("N4: a hinted turn whose custody sits in another agent's store refuses", async () => {
    const root = await admittedRoot(["a", "b"]);
    expect(claimTurn(root.store("b").db, "turn-k").admitted).toBe(true);
    expect(hintedRefusal({ agentId: "a", turnRunId: "turn-k", env: root.env })).toBe("present");
  });

  it("C10: a hint whose env names another, unadmitted root refuses root_not_admitted", async () => {
    await admittedRoot(["a"]);
    const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), "custody-second-root-"));
    scratch.push(otherRoot);
    const otherEnv = { ...process.env, OPENCLAW_STATE_DIR: otherRoot };
    openOpenClawStateDatabase({ env: otherEnv });
    const other = openOpenClawAgentDatabase({ agentId: "b", env: otherEnv });
    seedInventory(other.path, "turn-k");
    expect(hintedRefusal({ agentId: "b", turnRunId: "turn-k", env: otherEnv })).toBe(
      "root_not_admitted",
    );
    expect(hintedRefusal({ agentId: "b", sessionKey: "agent:b:main", env: otherEnv })).toBe(
      "root_not_admitted",
    );
  });

  it("C13 / N1c: a store at a configured path, outside agents/, is covered under its configured agent", async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "custody-configured-"));
    scratch.push(stateRoot);
    const agentDir = path.join(stateRoot, "elsewhere", "ops-home");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateRoot, "openclaw.json"),
      JSON.stringify({
        agents: {
          list: [
            { id: "main", default: true },
            { id: "ops", agentDir },
          ],
        },
      }),
    );
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateRoot };
    openOpenClawStateDatabase({ env });
    const opsPath = path.join(agentDir, "openclaw-agent.sqlite");
    const ops = openOpenClawAgentDatabase({ agentId: "ops", path: opsPath, env });
    expect(fs.existsSync(path.join(stateRoot, "agents", "ops"))).toBe(false);
    const root = createCustodyGateRoot([], { stateRoot });
    roots.push(root);
    await root.admit();
    adoptWithW1(ops.db as DatabaseSync, {
      agentId: "ops",
      sessionKey: "agent:ops:main",
      turnRunId: "turn-k",
      entryId: "e-ops",
    });
    expect(hintedRefusal({ agentId: "ops", sessionKey: "agent:ops:main", env })).toBe("present");
    expect(hintedRefusal({ sessionKey: "agent:ops:main", turnRunId: "turn-k", env })).toBe(
      "present",
    );
  });
  it("C13 (config source alone): a configured store with no registry row is covered under its configured agent", async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "custody-configured-only-"));
    scratch.push(stateRoot);
    const agentDir = path.join(stateRoot, "elsewhere", "ops-home");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateRoot, "openclaw.json"),
      JSON.stringify({
        agents: {
          list: [
            { id: "main", default: true },
            { id: "ops", agentDir },
          ],
        },
      }),
    );
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateRoot };
    const state = openOpenClawStateDatabase({ env });
    const ops = openOpenClawAgentDatabase({
      agentId: "ops",
      path: path.join(agentDir, "openclaw-agent.sqlite"),
      env,
    });
    const root = createCustodyGateRoot([], { stateRoot });
    roots.push(root);
    await root.admit();
    adoptWithW1(ops.db as DatabaseSync, {
      agentId: "ops",
      sessionKey: "agent:ops:main",
      turnRunId: "turn-k",
      entryId: "e-ops",
    });
    (state.db as DatabaseSync).prepare("DELETE FROM agent_databases WHERE agent_id = 'ops'").run();
    invalidateSqliteDatabaseGuard(
      peekSqliteDatabaseAdmissionRecordForPath(root.stateDbPath)!,
      "unscoped-write",
    );
    expect(await root.reloadRoster()).toBe(true);
    expect(hintedRefusal({ agentId: "ops", sessionKey: "agent:ops:main", env })).toBe("present");
    expect(hintedRefusal({ sessionKey: "agent:ops:main", env })).toBe("present");
  });
});

describe("custody behaviour controls: brackets on one thread (design §11.2, §6.2, §6.9)", () => {
  it("C5: a host addition that rolls back leaves K allowed and nothing refusing", async () => {
    const root = await admittedRoot(["a"]);
    const a = root.store("a");
    expect(() =>
      runSqliteImmediateTransactionSync(a.db, () => {
        claimTurn(a.db, "turn-k");
        throw new Error("writer failed after the claim");
      }),
    ).toThrow(/writer failed/);
    expect(evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env })).toEqual({
      verdict: "absent",
    });
    expect(evaluateContinuationCustodyPresence({ turnRunId: "turn-other", env: root.env })).toEqual(
      { verdict: "absent" },
    );
  });

  it("C15: inside its own addition, the writer's thread refuses K and allows an unrelated key", async () => {
    const root = await admittedRoot(["a"]);
    const a = root.store("a");
    const seen = runSqliteImmediateTransactionSync(a.db, () => {
      claimTurn(a.db, "turn-k");
      return {
        k: evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env }),
        other: evaluateContinuationCustodyPresence({ turnRunId: "turn-other", env: root.env }),
      };
    });
    expect(seen).toEqual({
      k: { verdict: "present", agentId: "a" },
      other: { verdict: "absent" },
    });
  });

  it("N10: after an inner savepoint rolls back K1, the writer's thread sees K1 absent and K0 present", async () => {
    const root = await admittedRoot(["a"]);
    const a = root.store("a");
    const seen = runSqliteImmediateTransactionSync(a.db, () => {
      claimTurn(a.db, "turn-k0");
      expect(() =>
        runSqliteImmediateTransactionSync(a.db, () => {
          claimTurn(a.db, "turn-k1");
          throw new Error("inner savepoint failed");
        }),
      ).toThrow(/inner savepoint failed/);
      return {
        k0: evaluateContinuationCustodyPresence({ turnRunId: "turn-k0", env: root.env }),
        k1: evaluateContinuationCustodyPresence({ turnRunId: "turn-k1", env: root.env }),
      };
    });
    expect(seen).toEqual({ k0: { verdict: "present", agentId: "a" }, k1: { verdict: "absent" } });
  });

  it("N5 (host half): an inner rollback's key is not published at the outer commit", async () => {
    const root = await admittedRoot(["a"]);
    const a = root.store("a");
    runSqliteImmediateTransactionSync(a.db, () => {
      claimTurn(a.db, "turn-k0");
      expect(() =>
        runSqliteImmediateTransactionSync(a.db, () => {
          claimTurn(a.db, "turn-k1");
          throw new Error("inner savepoint failed");
        }),
      ).toThrow(/inner savepoint failed/);
    });
    expect(evaluateContinuationCustodyPresence({ turnRunId: "turn-k0", env: root.env })).toEqual({
      verdict: "present",
      agentId: "a",
    });
    expect(evaluateContinuationCustodyPresence({ turnRunId: "turn-k1", env: root.env })).toEqual({
      verdict: "absent",
    });
  });

  it("N6: an outer rollback after an inner success refuses on other threads until it settles, then K1 is absent", async () => {
    const root = await admittedRoot(["a"]);
    const a = root.store("a");
    const check = await parkedCheck({ turnRunId: "turn-other", env: root.env });
    check.install(a.db, "AFTER UPDATE ON main.agent_turn_effect_inventory");
    expect(() =>
      runSqliteImmediateTransactionSync(a.db, () => {
        runSqliteImmediateTransactionSync(a.db, () => {
          claimTurn(a.db, "turn-k1");
        });
        a.db
          .prepare(
            "UPDATE agent_turn_effect_inventory SET updated_at = updated_at WHERE turn_run_id = 'turn-k1'",
          )
          .run();
        throw new Error("outer transaction failed after the inner release");
      }),
    ).toThrow(/outer transaction failed/);
    expect(await check.result()).toMatchObject({ verdict: "unknown", reason: "writer_in_flight" });
    expect(evaluateContinuationCustodyPresence({ turnRunId: "turn-k1", env: root.env })).toEqual({
      verdict: "absent",
    });
    expect(evaluateContinuationCustodyPresence({ turnRunId: "turn-other", env: root.env })).toEqual(
      { verdict: "absent" },
    );
  });

  it("N9: a custody statement with no post-commit scope refuses at A0 and writes nothing", async () => {
    const root = await admittedRoot(["a"]);
    const a = root.store("a");
    a.db.exec("BEGIN IMMEDIATE");
    let refusal: unknown;
    try {
      claimTurn(a.db, "turn-k");
    } catch (error) {
      refusal = error;
    } finally {
      a.db.exec("COMMIT");
    }
    expect(refusal).toBeInstanceOf(ContinuationCustodyWriteRefusedError);
    expect(refusal).toMatchObject({ reason: "no_transaction_scope" });
    expect(a.db.prepare("SELECT COUNT(*) AS count FROM agent_turn_effect_inventory").get()).toEqual(
      { count: 0 },
    );
    expect(evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env })).toEqual({
      verdict: "absent",
    });
  });
});

describe("custody behaviour controls: loads, revocation and replacement (design §11.2, §6.6)", () => {
  it("C9: a check racing the admission load refuses; after the awaited load it gives the true answer", async () => {
    const root = createCustodyGateRoot(["a"]);
    roots.push(root);
    const a = root.store("a");
    seedInventory(a.path, "turn-k");
    const admission = await admitContinuationCustodyRoot({
      env: root.env,
      deferStore: (location) => location === a.path,
    });
    expect(admission?.published).toBe(true);
    expect(hintedRefusal({ agentId: "a", turnRunId: "turn-k", env: root.env })).toBe("not_loaded");
    expect(hintedRefusal({ agentId: "a", turnRunId: "turn-other", env: root.env })).toBe(
      "not_loaded",
    );
    expect(await awaitContinuationCustodyAdmission({ env: root.env })).toBe(true);
    expect(hintedRefusal({ agentId: "a", turnRunId: "turn-k", env: root.env })).toBe("present");
    expect(hintedRefusal({ agentId: "a", turnRunId: "turn-other", env: root.env })).toBeUndefined();
  });

  it("C12: a turn whose inventory sits in a store not loaded here refuses before and after the roster loads", async () => {
    const root = createCustodyGateRoot(["a", "b"]);
    roots.push(root);
    const b = root.store("b");
    seedInventory(b.path, "turn-k");
    const rosterHeld = createDeferred();
    const storeHeld = createDeferred();
    const readOnly = readOnlyWorker.runSqliteReadOnlyOperation;
    const held = vi
      .spyOn(readOnlyWorker, "runSqliteReadOnlyOperation")
      .mockImplementation(async (...args) => {
        if (args[1].type === "continuationCustody.readRoster") {
          await rosterHeld.promise;
        }
        if (args[1].type === "continuationCustody.readStore" && args[0] === b.path) {
          await storeHeld.promise;
        }
        return await readOnly(...args);
      });
    onTestFinished(() => {
      rosterHeld.resolve();
      storeHeld.resolve();
      held.mockRestore();
    });
    const admission = admitContinuationCustodyRoot({ env: root.env });
    const hint = { sessionKey: "main", turnRunId: "turn-k", env: root.env };
    expect(hintedRefusal(hint)).toBe("roster_unknown");
    rosterHeld.resolve();
    await vi.waitFor(() => {
      expect(hintedRefusal(hint)).not.toBe("roster_unknown");
    });
    expect(hintedRefusal(hint)).toBe("not_loaded");
    storeHeld.resolve();
    expect((await admission)?.published).toBe(true);
    expect(hintedRefusal(hint)).toBe("present");
  });

  it("C17: a revocation followed by a change through another connection refuses until reload, then answers truly", async () => {
    const root = await admittedRoot(["a"]);
    const a = root.store("a");
    expect(hintedRefusal({ agentId: "a", turnRunId: "turn-k", env: root.env })).toBeUndefined();
    revokeSqliteDatabaseAdmissionsForPath(a.path);
    seedInventory(a.path, "turn-k");
    expect(hintedRefusal({ agentId: "a", turnRunId: "turn-k", env: root.env })).toBe("not_loaded");
    expect(await root.reload(a.path)).toBe(true);
    expect(hintedRefusal({ agentId: "a", turnRunId: "turn-k", env: root.env })).toBe("present");
  });

  it("C11: a store file replaced by one holding K refuses until the replacement loads, then refuses", async () => {
    const root = await admittedRoot(["a"]);
    const a = root.store("a");
    expect(hintedRefusal({ agentId: "a", turnRunId: "turn-k", env: root.env })).toBeUndefined();
    const replacementPath = path.join(root.stateRoot, "replacement.sqlite");
    a.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    fs.copyFileSync(a.path, replacementPath);
    seedInventory(replacementPath, "turn-k");
    closeOpenClawAgentDatabasesForTest();
    retireSqliteDatabaseAdmissionForPath(a.path);
    fs.renameSync(replacementPath, a.path);
    expect(hintedRefusal({ agentId: "a", turnRunId: "turn-k", env: root.env })).toBe("not_loaded");
    openOpenClawAgentDatabase({ agentId: "a", env: root.env });
    expect(hintedRefusal({ agentId: "a", turnRunId: "turn-k", env: root.env })).toBe("not_loaded");
    expect(await root.reload(a.path)).toBe(true);
    expect(hintedRefusal({ agentId: "a", turnRunId: "turn-k", env: root.env })).toBe("present");
  });
});

describe("custody behaviour controls: real worker writers (design §11.1, §11.2, §6.6, §6.7)", () => {
  it("C1: a worker writer that committed but has not reached A3 keeps the host refusing writer_in_flight", async () => {
    const root = await admittedRoot(["a"]);
    const a = root.store("a");
    const writer = track(
      startCustodyScriptedWorker({
        root,
        agentId: "a",
        body: `transaction(() => {
          stageRoot({ commit: () => pause(), rollback() {}, unknown() {} });
          claim("turn-k");
        });`,
      }),
    );
    await writer.paused();
    const committed = new DatabaseSync(a.path, { readOnly: true });
    try {
      expect(
        committed
          .prepare(
            "SELECT COUNT(*) AS count FROM agent_turn_effect_inventory WHERE turn_run_id = 'turn-k'",
          )
          .get(),
      ).toEqual({ count: 1 });
    } finally {
      committed.close();
    }
    expect(hintedRefusal({ agentId: "a", turnRunId: "turn-k", env: root.env })).toBe(
      "writer_in_flight",
    );
    writer.resume();
    expect(await writer.done()).toEqual({ ok: true });
    await vi.waitFor(() => {
      expect(hintedRefusal({ agentId: "a", turnRunId: "turn-k", env: root.env })).toBe("present");
    });
  });

  it("C2: a reload that starts while a worker is in flight never publishes over it", async () => {
    const root = await admittedRoot(["a"]);
    const a = root.store("a");
    let reads = 0;
    const later = createDeferred();
    const readOnly = readOnlyWorker.runSqliteReadOnlyOperation;
    const held = vi
      .spyOn(readOnlyWorker, "runSqliteReadOnlyOperation")
      .mockImplementation(async (...args) => {
        if (args[1].type === "continuationCustody.readStore" && args[0] === a.path && ++reads > 1) {
          await later.promise;
        }
        return await readOnly(...args);
      });
    onTestFinished(() => {
      later.resolve();
      held.mockRestore();
    });
    const writer = track(
      startCustodyWriterWorker({ root, agentId: "a", turnRunId: "turn-k", pause: true }),
    );
    await writer.paused();
    void root.reload(a.path);
    const k = { agentId: "a", turnRunId: "turn-k", env: root.env };
    expect(hintedRefusal(k)).toBe("writer_in_flight");
    expect(
      await observedWithin(
        () => hintedRefusal({ agentId: "a", turnRunId: "turn-other", env: root.env }) === undefined,
        500,
      ),
    ).toBe(false);
    writer.resume();
    expect(await writer.done()).toEqual({ ok: true });
    await vi.waitFor(() => {
      expect(hintedRefusal(k)).toBe("present");
    });
    expect(reads).toBeGreaterThanOrEqual(1);
  });

  it("C3: a load whose read finished before a host addition is discarded at publication", async () => {
    const root = await admittedRoot(["a"]);
    const a = root.store("a");
    const readDone = createDeferred();
    const release = createDeferred();
    let armed = true;
    const readOnly = readOnlyWorker.runSqliteReadOnlyOperation;
    const held = vi
      .spyOn(readOnlyWorker, "runSqliteReadOnlyOperation")
      .mockImplementation(async (...args) => {
        const result = await readOnly(...args);
        if (armed && args[1].type === "continuationCustody.readStore" && args[0] === a.path) {
          armed = false;
          readDone.resolve();
          await release.promise;
        }
        return result;
      });
    onTestFinished(() => {
      release.resolve();
      held.mockRestore();
    });
    const reload = root.reload(a.path);
    await readDone.promise;
    expect(claimTurn(a.db, "turn-k").admitted).toBe(true);
    expect(hintedRefusal({ agentId: "a", turnRunId: "turn-k", env: root.env })).toBe("present");
    release.resolve();
    expect(await reload).toBe(true);
    expect(hintedRefusal({ agentId: "a", turnRunId: "turn-k", env: root.env })).toBe("present");
  });

  it("C8: a store whose load fails refuses during the failure and after the retry", async () => {
    const root = await admittedRoot(["a"]);
    const a = root.store("a");
    adoptWithW1(a.db, {
      agentId: "a",
      sessionKey: "agent:a:main",
      turnRunId: "turn-k",
      entryId: "e1",
    });
    const hint = { agentId: "a", turnRunId: "turn-k", env: root.env };
    expect(hintedRefusal(hint)).toBe("present");
    let failures = 1;
    const retryStarted = createDeferred();
    const retryHeld = createDeferred();
    const readOnly = readOnlyWorker.runSqliteReadOnlyOperation;
    const held = vi
      .spyOn(readOnlyWorker, "runSqliteReadOnlyOperation")
      .mockImplementation(async (...args) => {
        if (args[1].type === "continuationCustody.readStore" && args[0] === a.path) {
          if (failures-- > 0) {
            throw new Error("custody store read failed");
          }
          retryStarted.resolve();
          await retryHeld.promise;
        }
        return await readOnly(...args);
      });
    onTestFinished(() => {
      retryHeld.resolve();
      held.mockRestore();
    });
    invalidateSqliteDatabaseGuard(
      peekSqliteDatabaseAdmissionRecordForPath(a.path)!,
      "unscoped-write",
    );
    expect(
      await observedBefore(() => hintedRefusal(hint) === undefined, retryStarted.promise),
    ).toBe(false);
    expect(hintedRefusal(hint)).toBe("present");
    retryHeld.resolve();
    await vi.waitFor(() => {
      expect(hintedRefusal(hint)).toBe("present");
    });
  });

  it("N5 (real worker): a bracket first opened inside a savepoint that rolls back still covers the outer addition", async () => {
    const root = await admittedRoot(["a"]);
    const writer = track(
      startCustodyScriptedWorker({
        root,
        agentId: "a",
        body: `transaction(() => {
          try {
            transaction(() => {
              claim("turn-k1");
              throw new Error("inner savepoint failed");
            });
          } catch {}
          claim("turn-k0");
          pause();
        });`,
      }),
    );
    await writer.paused();
    const k0 = { agentId: "a", turnRunId: "turn-k0", env: root.env };
    const k1 = { agentId: "a", turnRunId: "turn-k1", env: root.env };
    const other = { agentId: "a", turnRunId: "turn-other", env: root.env };
    expect(hintedRefusal(k0)).toBe("writer_in_flight");
    expect(await observedWithin(() => hintedRefusal(other) === undefined, 1_000)).toBe(false);
    writer.resume();
    expect(await writer.done()).toEqual({ ok: true });
    await vi.waitFor(() => {
      expect(hintedRefusal(k0)).toBe("present");
    });
    expect(hintedRefusal(k1)).toBeUndefined();
  });

  it("N8: a worker killed inside a nested transaction refuses until the exit hook, then nothing is held", async () => {
    const root = await admittedRoot(["a"]);
    const writer = track(
      startCustodyScriptedWorker({
        root,
        agentId: "a",
        body: `transaction(() => {
          claim("turn-k0");
          transaction(() => {
            claim("turn-k1");
            pause();
          });
        });`,
      }),
    );
    await writer.paused();
    const k0 = { agentId: "a", turnRunId: "turn-k0", env: root.env };
    const k1 = { agentId: "a", turnRunId: "turn-k1", env: root.env };
    expect(hintedRefusal(k0)).toBe("writer_in_flight");
    await writer.kill();
    await vi.waitFor(() => {
      expect(hintedRefusal(k0)).toBeUndefined();
      expect(hintedRefusal(k1)).toBeUndefined();
    });
  });

  it("N14: a worker writer on a connection with no host-admitted lease refuses at A0 before any statement", async () => {
    const root = await admittedRoot(["a"]);
    const a = root.store("a");
    const writer = track(
      startCustodyScriptedWorker({
        root,
        agentId: "a",
        body: `const location = handle.path;
        closeLeasedHandles();
        const raw = openRaw(location);
        try {
          runSqliteImmediateTransactionSync(raw, () =>
            claimContinuationEffectOperation(raw, {
              turnRunId: "turn-k",
              entryIds: ["turn-k-entry"],
              rootEntryIds: ["turn-k-entry"],
              effectKind: "tool",
              conflictScopeKey: "scripted:turn-k",
              payloadDigestSha256: "0".repeat(64),
              payloadJson: "{}",
              now: Date.now(),
            }),
          );
          setReport("written");
        } catch (error) {
          setReport(error && error.reason ? error.reason : String(error));
        } finally {
          raw.close();
        }`,
      }),
    );
    expect(await writer.done()).toEqual({ ok: true, report: "owner_unknown" });
    expect(a.db.prepare("SELECT COUNT(*) AS count FROM agent_turn_effect_inventory").get()).toEqual(
      { count: 0 },
    );
    expect(hintedRefusal({ agentId: "a", turnRunId: "turn-k", env: root.env })).toBeUndefined();
  });

  it("C16: after the custody boot rebinds a not_sent row and the fence completes, the fresh turn refuses", async () => {
    const root = await admittedRoot(["a"]);
    const a = root.store("a");
    allocateGatewayContinuationBootEpoch(
      openOpenClawStateDatabase({ env: root.env }).db as DatabaseSync,
    );
    adoptWithW1(a.db, {
      agentId: "a",
      sessionKey: "agent:a:main",
      turnRunId: "turn-k",
      entryId: "e1",
    });
    await withEnvAsync({ OPENCLAW_STATE_DIR: root.stateRoot }, async () => {
      beginContinuationBootFenceGate();
      const fence = waitForContinuationBootFenceReady();
      const boot = runContinuationCustodyBoot({
        armedAt: Date.now(),
        whenSubagentRegistryActivated: () => new Promise<void>(() => {}),
      });
      void boot.catch(() => {});
      await fence;
      const fresh = a.db
        .prepare(
          "SELECT execution_turn_run_id AS turn FROM agent_delivery_adoptions WHERE entry_id = 'e1'",
        )
        .get() as { turn: string };
      expect(fresh.turn).not.toBe("turn-k");
      expect(hintedRefusal({ turnRunId: fresh.turn, env: root.env })).toBe("present");
    });
  });
});
