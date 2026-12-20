import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { trackSqliteDatabaseAdmissionWorker } from "../infra/sqlite-database-admission.js";
import { createSqliteDatabaseAdmissionRelay } from "../infra/sqlite-worker-operation-admission.js";
import {
  admitContinuationCustodyForTest,
  type ContinuationCustodyTestAdmission,
} from "./continuation-custody-admission.test-support.js";
import type { ContinuationCustodyVerdict } from "./continuation-custody-presence.js";
import { claimContinuationEffectOperation } from "./continuation-effect-ledger.js";
import { closeOpenClawAgentDatabasesForTest } from "./openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "./openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "./openclaw-state-db-cache.js";

const roots: string[] = [];
const admissions: ContinuationCustodyTestAdmission[] = [];
const workers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of workers.splice(0)) {
    await close();
  }
  for (const admission of admissions.splice(0)) {
    admission.close();
  }
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

type ReaderVerdicts = {
  beforeExchange: ContinuationCustodyVerdict;
  exchanged: boolean;
  afterExchange: ContinuationCustodyVerdict;
  unrelatedAfterExchange: ContinuationCustodyVerdict;
};

const STARTED = 1;
const PUBLISHED = 2;

function startExchangingReader(env: NodeJS.ProcessEnv, turnRunId: string) {
  const barrier = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const relay = createSqliteDatabaseAdmissionRelay(() => {});
  const worker = new Worker(
    `
    const { parentPort, workerData } = require("node:worker_threads");
    (async () => {
      const { register } = await import(workerData.loader);
      register();
      const admission = await import(workerData.admission);
      const { exchangeSqliteDatabaseAdmissions } = await import(workerData.relay);
      const presence = await import(workerData.presence);
      const barrier = new Int32Array(workerData.barrier);
      Atomics.store(barrier, 0, ${STARTED});
      Atomics.notify(barrier, 0);
      while (Atomics.load(barrier, 0) !== ${PUBLISHED}) {
        Atomics.wait(barrier, 0, ${STARTED}, 1000);
      }
      const hint = { agentId: "main", sessionKey: "agent:main:main", turnRunId: workerData.turnRunId, env: workerData.env };
      const beforeExchange = presence.evaluateContinuationCustodyPresence(hint);
      const result = admission.withSqliteDatabaseAdmissionExchange(
        (records, location, create, observed) =>
          exchangeSqliteDatabaseAdmissions(workerData.port, records, location, create, observed),
        () => {
          const exchanged = presence.exchangeContinuationCustodyAdmissions(workerData.env);
          return {
            exchanged,
            afterExchange: presence.evaluateContinuationCustodyPresence(hint),
            unrelatedAfterExchange: presence.evaluateContinuationCustodyPresence({ ...hint, turnRunId: "turn-unrelated" }),
          };
        },
      );
      parentPort.postMessage({ ok: true, verdicts: { beforeExchange, ...result } });
    })().catch((error) => { parentPort.postMessage({ ok: false, error: String(error && error.stack || error).slice(0, 2000) }); });
  `,
    {
      eval: true,
      execArgv: [],
      workerData: {
        env,
        turnRunId,
        barrier: barrier.buffer,
        port: relay.port,
        loader: import.meta.resolve("tsx/esm/api"),
        admission: new URL("../infra/sqlite-database-admission.ts", import.meta.url).href,
        relay: new URL("../infra/sqlite-worker-database-admission-relay.ts", import.meta.url).href,
        presence: new URL("./continuation-custody-presence.ts", import.meta.url).href,
      },
      transferList: [relay.port],
    },
  );
  trackSqliteDatabaseAdmissionWorker(worker);
  workers.push(async () => {
    await worker.terminate();
    await relay.finish();
  });
  const result = new Promise<ReaderVerdicts>((resolve, reject) => {
    worker.once("message", (message: { ok: boolean; verdicts?: ReaderVerdicts; error?: string }) =>
      message.ok && message.verdicts
        ? resolve(message.verdicts)
        : reject(new Error(message.error ?? "reader failed")),
    );
    worker.once("error", reject);
  });
  return {
    async started() {
      while (Atomics.load(barrier, 0) !== STARTED) {
        await Atomics.waitAsync(barrier, 0, Atomics.load(barrier, 0), 1000).value;
      }
    },
    published() {
      Atomics.store(barrier, 0, PUBLISHED);
      Atomics.notify(barrier, 0);
    },
    result: () => result,
  };
}

describe("worker readers exchange admissions before their work (item 3)", () => {
  it("refuses on superseded facts until the exchange, then answers from the host's publication", async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "custody-worker-exchange-"));
    roots.push(stateRoot);
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateRoot };
    // SAFETY: the exchange control runs on the all-SQLite process the custody owner serves.
    const db = openOpenClawAgentDatabase({ agentId: "main", env }).db as DatabaseSync;
    const custody = await admitContinuationCustodyForTest(env);
    admissions.push(custody);
    await custody.ready();
    const reader = startExchangingReader(env, "turn-k");
    await reader.started();
    const claim = claimContinuationEffectOperation(db, {
      turnRunId: "turn-k",
      entryIds: ["entry-k"],
      rootEntryIds: ["entry-k"],
      effectKind: "tool",
      conflictScopeKey: "tool:write",
      payloadDigestSha256: "0".repeat(64),
      payloadJson: "{}",
      now: Date.now(),
    });
    expect(claim.admitted).toBe(true);
    reader.published();
    const verdicts = await reader.result();
    expect(verdicts.beforeExchange).toMatchObject({ verdict: "unknown" });
    expect(verdicts.exchanged).toBe(true);
    expect(verdicts.afterExchange).toEqual({ verdict: "present", agentId: "main" });
    expect(verdicts.unrelatedAfterExchange).toEqual({ verdict: "absent" });
  });
});
