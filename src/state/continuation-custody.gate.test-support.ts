import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { MessageChannel, Worker, type MessagePort } from "node:worker_threads";
import { readGatewayLockProcessNamespace } from "../infra/gateway-lock-payload.js";
import { acquireGatewayStateOwner } from "../infra/gateway-state-owner.js";
import {
  captureSqliteDatabaseAdmissions,
  trackSqliteDatabaseAdmissionWorker,
} from "../infra/sqlite-database-admission.js";
import { createSqliteDatabaseAdmissionRelay } from "../infra/sqlite-worker-operation-admission.js";
import {
  admitContinuationCustodyRoot,
  closeContinuationCustodyAdmission,
  scheduleContinuationCustodyRosterLoad,
  scheduleContinuationCustodyStoreLoad,
} from "./continuation-custody-admission.js";
import type {
  ContinuationCustodyPresenceHint,
  ContinuationCustodyVerdict,
} from "./continuation-custody-presence.js";
import {
  acquireAgentDeliveryLease,
  commitDeliveryAdoptionInAgentDatabase,
} from "./continuation-lineage-adoption.js";
import { closeOpenClawAgentDatabasesForTest } from "./openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "./openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "./openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";

export type CustodyGateRoot = {
  stateRoot: string;
  stateDbPath: string;
  env: NodeJS.ProcessEnv;
  store(agentId: string): { db: DatabaseSync; path: string };
  admit(): Promise<void>;
  reloadRoster(): Promise<boolean>;
  reload(location: string): Promise<boolean>;
  close(): void;
};

export function createCustodyGateRoot(
  agentIds: readonly string[],
  options: { stateRoot?: string } = {},
): CustodyGateRoot {
  const stateRoot = options.stateRoot ?? fs.mkdtempSync(path.join(os.tmpdir(), "custody-gate-"));
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateRoot };
  const stateDbPath = resolveOpenClawStateSqlitePath(env);
  openOpenClawStateDatabase({ env });
  const owner = acquireGatewayStateOwner({
    databasePath: stateDbPath,
    payload: {
      role: "gateway",
      pid: process.pid,
      createdAt: new Date().toISOString(),
      configPath: path.join(stateRoot, "openclaw.json"),
      processNamespace: readGatewayLockProcessNamespace(),
    },
  });
  const stores = new Map<string, { db: DatabaseSync; path: string }>();
  const store = (agentId: string) => {
    let opened = stores.get(agentId);
    if (!opened) {
      const handle = openOpenClawAgentDatabase({ agentId, env });
      // SAFETY: the gate runs on the all-SQLite process the design's G controls require.
      opened = { db: handle.db as DatabaseSync, path: handle.path };
      stores.set(agentId, opened);
    }
    return opened;
  };
  for (const agentId of agentIds) {
    store(agentId);
  }
  return {
    stateRoot,
    stateDbPath,
    env,
    store,
    async admit() {
      const admission = await admitContinuationCustodyRoot({ env });
      if (!admission) {
        throw new Error("custody gate root was not admitted");
      }
    },
    reloadRoster: () => scheduleContinuationCustodyRosterLoad(),
    reload: (location) => scheduleContinuationCustodyStoreLoad(location),
    close() {
      closeContinuationCustodyAdmission();
      closeOpenClawAgentDatabasesForTest();
      closeOpenClawStateDatabaseForTest();
      owner.release();
      fs.rmSync(stateRoot, { recursive: true, force: true });
    },
  };
}

export function seedSessionNode(db: DatabaseSync, sessionKey: string, sessionId: string): void {
  db.prepare(
    `INSERT OR REPLACE INTO session_nodes(
      session_key, current_session_id, entry_json, updated_at, owner_lineage_id
    ) VALUES (?, ?, '{"lifecycleRevision":"rev-1"}', ?, 'lin-1')`,
  ).run(sessionKey, sessionId, Date.now());
}

export function adoptWithW1(
  db: DatabaseSync,
  params: {
    agentId: string;
    sessionKey: string;
    turnRunId: string;
    entryId: string;
    existingSession?: { sessionId: string; lifecycleRevision: string };
  },
) {
  const sessionId = params.existingSession?.sessionId ?? `${params.entryId}-session`;
  if (!params.existingSession) {
    seedSessionNode(db, params.sessionKey, sessionId);
  }
  const now = Date.now();
  const lease = acquireAgentDeliveryLease(db, {
    entryId: params.entryId,
    turnRunId: params.turnRunId,
    leaseTtlMs: 30_000,
    now,
  });
  const result = commitDeliveryAdoptionInAgentDatabase(db, {
    entryId: params.entryId,
    rootEntryId: params.entryId,
    sourceRecordId: null,
    originSummaryJson: "{}",
    turnRunId: params.turnRunId,
    fencingGeneration: lease.fencingGeneration,
    bootEpoch: 1,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    ownerLineageId: "lin-1",
    recoveryPrincipalId: null,
    authorityEpoch: 1,
    adoptedSessionId: sessionId,
    adoptedLifecycleRevision: params.existingSession?.lifecycleRevision ?? "rev-1",
    expectedRecipientEpoch: null,
    payloadJson: "{}",
    now,
  });
  if (!result.adopted) {
    throw new Error(`W1 refused the fixture adoption: ${result.reason}`);
  }
}

export type CustodyReaderWorker = {
  paused(): Promise<void>;
  resume(): void;
  verdict(): Promise<ContinuationCustodyVerdict>;
  close(): Promise<void>;
};

const PAUSED = 1;
const RESUMED = 2;

export function startCustodyReaderWorker(params: {
  hint: ContinuationCustodyPresenceHint;
  pauseAfterLocations?: readonly string[];
  pauseWindows?: number;
}): CustodyReaderWorker {
  const barrier = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2));
  const { port1: hostPort, port2: workerPort } = new MessageChannel();
  const worker = new Worker(
    `
    const { parentPort, workerData, receiveMessageOnPort } = require("node:worker_threads");
    (async () => {
      const { register } = await import(workerData.loader);
      register();
      const { installSqliteDatabaseAdmissions } = await import(workerData.admission);
      const { scanSqliteDatabaseFactsConsistently } = await import(workerData.scan);
      const presence = await import(workerData.presence);
      const barrier = new Int32Array(workerData.barrier);
      const scan = presence.prepareContinuationCustodyScan(workerData.hint);
      if (!("plan" in scan)) {
        parentPort.postMessage({ verdict: scan });
        return;
      }
      let windows = workerData.pauseWindows;
      const evaluate = scan.plan.evaluate;
      scan.plan.evaluate = (entry, payload, pending) => {
        const verdict = evaluate(entry, payload, pending);
        if (windows > 0 && workerData.pauseAfterLocations.includes(entry.location)) {
          windows--;
          Atomics.store(barrier, 1, 0);
          Atomics.store(barrier, 0, ${PAUSED});
          Atomics.notify(barrier, 0);
          while (Atomics.load(barrier, 1) !== ${RESUMED}) {
            Atomics.wait(barrier, 1, 0, 1000);
          }
          Atomics.store(barrier, 0, 0);
          const update = receiveMessageOnPort(workerData.port);
          if (update) {
            installSqliteDatabaseAdmissions(update.message, "parent");
          }
        }
        return verdict;
      };
      parentPort.postMessage({ verdict: scan.finish(scanSqliteDatabaseFactsConsistently(scan.plan)) });
    })().catch((error) => { parentPort.postMessage({ error: String(error && error.stack || error) }); });
  `,
    {
      eval: true,
      execArgv: [],
      workerData: {
        hint: params.hint,
        pauseAfterLocations: params.pauseAfterLocations ?? [],
        pauseWindows: params.pauseWindows ?? (params.pauseAfterLocations?.length ? 1 : 0),
        barrier: barrier.buffer,
        port: workerPort,
        loader: import.meta.resolve("tsx/esm/api"),
        admission: new URL("../infra/sqlite-database-admission.ts", import.meta.url).href,
        scan: new URL("../infra/sqlite-database-consistent-scan.ts", import.meta.url).href,
        presence: new URL("./continuation-custody-presence.ts", import.meta.url).href,
      },
      transferList: [workerPort as MessagePort],
    },
  );
  const result = new Promise<ContinuationCustodyVerdict>((resolve, reject) => {
    worker.once("message", (message: { verdict?: ContinuationCustodyVerdict; error?: string }) => {
      if (message.verdict) {
        resolve(message.verdict);
      } else {
        reject(new Error(message.error ?? "reader worker failed"));
      }
    });
    worker.once("error", reject);
  });
  return {
    async paused() {
      while (Atomics.load(barrier, 0) !== PAUSED) {
        const waited = Atomics.waitAsync(barrier, 0, Atomics.load(barrier, 0), 1000);
        await waited.value;
      }
    },
    resume() {
      hostPort.postMessage(captureSqliteDatabaseAdmissions(), []);
      Atomics.store(barrier, 1, RESUMED);
      Atomics.notify(barrier, 1);
    },
    verdict: () => result,
    async close() {
      hostPort.close();
      await worker.terminate();
    },
  };
}

export type CustodyWriterWorker = {
  paused(): Promise<void>;
  resume(): void;
  /** Kills the thread from outside: no JavaScript on it unwinds, as in a crash. */
  kill(): Promise<number>;
  done(): Promise<{ ok: true; report?: unknown } | { ok: false; error: string }>;
  close(): Promise<void>;
};

export function startCustodyWriterWorker(params: {
  root: CustodyGateRoot;
  agentId: string;
  turnRunId: string;
  pause: boolean;
  pauseBeforeWrite?: boolean;
  exitBeforeSettle?: boolean;
  rebindEntryId?: string;
}): CustodyWriterWorker {
  const location = params.root.store(params.agentId).path;
  const snapshot = captureSqliteDatabaseAdmissions().find((entry) => entry.location === location);
  if (!snapshot) {
    throw new Error("writer store is not admitted on the host");
  }
  const relay = createSqliteDatabaseAdmissionRelay(() => {});
  relay.bindDatabaseAuthority({
    databasePath: location,
    databaseIdentity: { ...snapshot.physicalIdentity, databasePath: location },
    assertAccess() {},
    acquireSchema() {
      throw new Error("Unexpected schema acquisition");
    },
  });
  const barrier = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2));
  const worker = new Worker(
    `
    const { parentPort, workerData } = require("node:worker_threads");
    (async () => {
      const { register } = await import(workerData.loader);
      register();
      const admission = await import(workerData.admission);
      const { exchangeSqliteDatabaseAdmissions } = await import(workerData.relay);
      const { openOpenClawAgentDatabase } = await import(workerData.agentDb);
      const { claimContinuationEffectOperation } = await import(workerData.ledger);
      const { rebindCarriedDeliveryAdoptionTurn } = await import(workerData.adoption);
      const barrier = new Int32Array(workerData.barrier);
      const exchange = (callback) => admission.withSqliteDatabaseAdmissionExchange(
        (records, location, create, observed) =>
          exchangeSqliteDatabaseAdmissions(workerData.port, records, location, create, observed),
        callback);
      exchange(() => {
        const handle = openOpenClawAgentDatabase({ agentId: workerData.agentId, env: workerData.env });
        if (workerData.pauseBeforeWrite) {
          Atomics.store(barrier, 0, ${PAUSED});
          Atomics.notify(barrier, 0);
          while (Atomics.load(barrier, 1) !== ${RESUMED}) {
            Atomics.wait(barrier, 1, 0, 1000);
          }
          Atomics.store(barrier, 0, 0);
          Atomics.store(barrier, 1, 0);
        }
        if (workerData.pause) {
          handle.db.function("custody_gate_pause", () => {
            Atomics.store(barrier, 0, ${PAUSED});
            Atomics.notify(barrier, 0);
            while (Atomics.load(barrier, 1) !== ${RESUMED}) {
              Atomics.wait(barrier, 1, 0, 1000);
            }
            if (workerData.exitBeforeSettle) {
              process.exit(0);
            }
            return 0;
          });
          handle.db.exec(
            "CREATE TEMP TRIGGER custody_gate_pause AFTER INSERT ON main.agent_turn_effect_inventory BEGIN SELECT custody_gate_pause(); END",
          );
        }
        if (workerData.rebindEntryId) {
          rebindCarriedDeliveryAdoptionTurn(handle.db, {
            entryId: workerData.rebindEntryId,
            turnRunId: workerData.turnRunId,
            now: Date.now(),
          });
          return;
        }
        claimContinuationEffectOperation(handle.db, {
          turnRunId: workerData.turnRunId,
          entryIds: [workerData.turnRunId + "-entry"],
          rootEntryIds: [workerData.turnRunId + "-entry"],
          effectKind: "tool",
          conflictScopeKey: "gate:" + workerData.turnRunId,
          payloadDigestSha256: "0".repeat(64),
          payloadJson: "{}",
          now: Date.now(),
        });
      });
      parentPort.postMessage({ ok: true });
    })().catch((error) => { parentPort.postMessage({ ok: false, error: String(error && error.stack || error).slice(0, 2000) }); });
  `,
    {
      eval: true,
      execArgv: [],
      workerData: {
        env: params.root.env,
        agentId: params.agentId,
        turnRunId: params.turnRunId,
        pause: params.pause,
        pauseBeforeWrite: params.pauseBeforeWrite === true,
        exitBeforeSettle: params.exitBeforeSettle === true,
        rebindEntryId: params.rebindEntryId,
        barrier: barrier.buffer,
        port: relay.port,
        loader: import.meta.resolve("tsx/esm/api"),
        admission: new URL("../infra/sqlite-database-admission.ts", import.meta.url).href,
        relay: new URL("../infra/sqlite-worker-database-admission-relay.ts", import.meta.url).href,
        agentDb: new URL("./openclaw-agent-db.ts", import.meta.url).href,
        ledger: new URL("./continuation-effect-ledger.ts", import.meta.url).href,
        adoption: new URL("./continuation-lineage-adoption.ts", import.meta.url).href,
      },
      transferList: [relay.port],
    },
  );
  trackSqliteDatabaseAdmissionWorker(worker);
  const done = new Promise<{ ok: true; report?: unknown } | { ok: false; error: string }>(
    (resolve) => {
      worker.once("message", resolve);
      worker.once("exit", () => resolve({ ok: false, error: "exited" }));
    },
  );
  return {
    async paused() {
      while (Atomics.load(barrier, 0) !== PAUSED) {
        await Atomics.waitAsync(barrier, 0, Atomics.load(barrier, 0), 1000).value;
      }
    },
    resume() {
      Atomics.store(barrier, 1, RESUMED);
      Atomics.notify(barrier, 1);
    },
    kill: () => worker.terminate(),
    done: () => done,
    async close() {
      await worker.terminate();
      await relay.finish();
    },
  };
}

/**
 * A real worker writer that runs `body` inside an admission-relay exchange with the store open.
 * The body sees `handle` (the opened store), `claim(turnRunId)` (W3), `transaction(fn)` (the
 * production immediate transaction), `stageRoot(state)` (a root-level transaction state),
 * `pause()` (a barrier the test resumes), `openRaw(location)` (a plain connection with no agent
 * database lease), `closeLeasedHandles()`, `setReport(value)` and `process`.
 */
export function startCustodyScriptedWorker(params: {
  root: CustodyGateRoot;
  agentId: string;
  body: string;
}): CustodyWriterWorker {
  const location = params.root.store(params.agentId).path;
  const snapshot = captureSqliteDatabaseAdmissions().find((entry) => entry.location === location);
  if (!snapshot) {
    throw new Error("scripted writer store is not admitted on the host");
  }
  const relay = createSqliteDatabaseAdmissionRelay(() => {});
  relay.bindDatabaseAuthority({
    databasePath: location,
    databaseIdentity: { ...snapshot.physicalIdentity, databasePath: location },
    assertAccess() {},
    acquireSchema() {
      throw new Error("Unexpected schema acquisition");
    },
  });
  const barrier = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2));
  const worker = new Worker(
    `
    const { parentPort, workerData } = require("node:worker_threads");
    (async () => {
      const { register } = await import(workerData.loader);
      register();
      const admission = await import(workerData.admission);
      const { exchangeSqliteDatabaseAdmissions } = await import(workerData.relay);
      const { openOpenClawAgentDatabase } = await import(workerData.agentDb);
      const { claimContinuationEffectOperation } = await import(workerData.ledger);
      const { runSqliteImmediateTransactionSync } = await import(workerData.transaction);
      const { stageSqliteRootTransactionState } = await import(workerData.postCommit);
      const { openNodeSqliteDatabase } = await import(workerData.nodeSqlite);
      const { closeOpenClawAgentDatabasesForTest } = await import(workerData.agentLifecycle);
      const barrier = new Int32Array(workerData.barrier);
      let report;
      const pause = () => {
        Atomics.store(barrier, 1, 0);
        Atomics.store(barrier, 0, ${PAUSED});
        Atomics.notify(barrier, 0);
        while (Atomics.load(barrier, 1) !== ${RESUMED}) {
          Atomics.wait(barrier, 1, 0, 1000);
        }
        Atomics.store(barrier, 0, 0);
      };
      admission.withSqliteDatabaseAdmissionExchange(
        (records, location, create, observed) =>
          exchangeSqliteDatabaseAdmissions(workerData.port, records, location, create, observed),
        () => {
          const handle = openOpenClawAgentDatabase({ agentId: workerData.agentId, env: workerData.env });
          const claim = (turnRunId) => claimContinuationEffectOperation(handle.db, {
            turnRunId,
            entryIds: [turnRunId + "-entry"],
            rootEntryIds: [turnRunId + "-entry"],
            effectKind: "tool",
            conflictScopeKey: "scripted:" + turnRunId,
            payloadDigestSha256: "0".repeat(64),
            payloadJson: "{}",
            now: Date.now(),
          });
          const transaction = (fn) => runSqliteImmediateTransactionSync(handle.db, fn);
          const stageRoot = (state) => stageSqliteRootTransactionState(handle.db, state);
          const openRaw = (location = handle.path) => openNodeSqliteDatabase(location);
          const closeLeasedHandles = () => closeOpenClawAgentDatabasesForTest();
          const setReport = (value) => { report = value; };
          ${params.body}
        },
      );
      parentPort.postMessage({ ok: true, report });
    })().catch((error) => { parentPort.postMessage({ ok: false, error: String(error && error.stack || error).slice(0, 2000) }); });
  `,
    {
      eval: true,
      execArgv: [],
      workerData: {
        env: params.root.env,
        agentId: params.agentId,
        barrier: barrier.buffer,
        port: relay.port,
        loader: import.meta.resolve("tsx/esm/api"),
        admission: new URL("../infra/sqlite-database-admission.ts", import.meta.url).href,
        relay: new URL("../infra/sqlite-worker-database-admission-relay.ts", import.meta.url).href,
        agentDb: new URL("./openclaw-agent-db.ts", import.meta.url).href,
        ledger: new URL("./continuation-effect-ledger.ts", import.meta.url).href,
        transaction: new URL("../infra/sqlite-transaction.ts", import.meta.url).href,
        postCommit: new URL("../infra/sqlite-post-commit.ts", import.meta.url).href,
        nodeSqlite: new URL("../infra/node-sqlite.ts", import.meta.url).href,
        agentLifecycle: new URL("./openclaw-agent-db-lifecycle.ts", import.meta.url).href,
      },
      transferList: [relay.port],
    },
  );
  trackSqliteDatabaseAdmissionWorker(worker);
  const done = new Promise<{ ok: true; report?: unknown } | { ok: false; error: string }>(
    (resolve) => {
      worker.once("message", resolve);
      worker.once("exit", () => resolve({ ok: false, error: "exited" }));
    },
  );
  return {
    async paused() {
      while (Atomics.load(barrier, 0) !== PAUSED) {
        await Atomics.waitAsync(barrier, 0, Atomics.load(barrier, 0), 1000).value;
      }
    },
    resume() {
      Atomics.store(barrier, 1, RESUMED);
      Atomics.notify(barrier, 1);
    },
    kill: () => worker.terminate(),
    done: () => done,
    async close() {
      await worker.terminate();
      await relay.finish();
    },
  };
}

export type ParkedCustodyCheck = {
  ready(): Promise<void>;
  install(db: DatabaseSync, trigger: string): void;
  result(): Promise<ContinuationCustodyVerdict>;
  verdict(): Promise<ContinuationCustodyVerdict["verdict"]>;
  close(): Promise<void>;
};

/**
 * A reader on another real thread that checks custody while a host writer is parked inside its
 * transaction. At the barrier the host hands the reader its current admissions, as an admission
 * exchange would, so the reader judges the host's live records rather than an empty registry.
 */
export function parkWriterForCustodyCheck(
  hint: ContinuationCustodyPresenceHint,
): ParkedCustodyCheck {
  const shared = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 3));
  const { port1: hostPort, port2: workerPort } = new MessageChannel();
  const worker = new Worker(
    `
    const { parentPort, workerData, receiveMessageOnPort } = require("node:worker_threads");
    (async () => {
      const { register } = await import(workerData.loader);
      register();
      const { installSqliteDatabaseAdmissions } = await import(workerData.admission);
      const presence = await import(workerData.presence);
      const shared = new Int32Array(workerData.shared);
      Atomics.store(shared, 2, 1);
      Atomics.notify(shared, 2);
      while (Atomics.load(shared, 0) !== 1) {
        Atomics.wait(shared, 0, 0, 1000);
      }
      const update = receiveMessageOnPort(workerData.port);
      if (update) {
        installSqliteDatabaseAdmissions(update.message, "parent");
      }
      let verdict;
      try {
        verdict = presence.evaluateContinuationCustodyPresence(workerData.hint);
      } catch (error) {
        verdict = { error: String(error && error.stack || error).slice(0, 2000) };
      }
      parentPort.postMessage(verdict);
      Atomics.store(shared, 1, 1);
      Atomics.notify(shared, 1);
    })().catch((error) => {
      parentPort.postMessage({ error: String(error && error.stack || error).slice(0, 2000) });
      Atomics.store(shared, 1, 1);
      Atomics.notify(shared, 1);
    });
  `,
    {
      eval: true,
      execArgv: [],
      workerData: {
        hint,
        shared: shared.buffer,
        port: workerPort,
        loader: import.meta.resolve("tsx/esm/api"),
        admission: new URL("../infra/sqlite-database-admission.ts", import.meta.url).href,
        presence: new URL("./continuation-custody-presence.ts", import.meta.url).href,
      },
      transferList: [workerPort as MessagePort],
    },
  );
  const ready = (async () => {
    while (Atomics.load(shared, 2) !== 1) {
      await Atomics.waitAsync(shared, 2, 0, 1000).value;
    }
  })();
  const message = new Promise<ContinuationCustodyVerdict | { error: string }>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  let parked = false;
  const result = async () => {
    await ready;
    if (!parked) {
      throw new Error("the custody check never parked inside the writer's transaction");
    }
    const verdict = await message;
    if ("error" in verdict) {
      throw new Error(`parked custody check failed: ${verdict.error}`);
    }
    return verdict;
  };
  return {
    ready: () => ready,
    install(db, trigger) {
      db.function("custody_gate_check", () => {
        if (parked) {
          return 0;
        }
        parked = true;
        hostPort.postMessage(captureSqliteDatabaseAdmissions(), []);
        Atomics.store(shared, 0, 1);
        Atomics.notify(shared, 0);
        while (Atomics.load(shared, 1) === 0) {
          Atomics.wait(shared, 1, 0, 1000);
        }
        return 0;
      });
      db.exec(
        `CREATE TEMP TRIGGER custody_gate_check ${trigger} BEGIN SELECT custody_gate_check(); END`,
      );
    },
    result,
    verdict: async () => (await result()).verdict,
    async close() {
      hostPort.close();
      await worker.terminate();
    },
  };
}
