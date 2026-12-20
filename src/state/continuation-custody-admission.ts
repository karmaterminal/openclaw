import path from "node:path";
import { threadId } from "node:worker_threads";
import { resolveStateDir } from "../config/state-dir.js";
import { getDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { captureGatewayStateOwner } from "../infra/gateway-state-owner.js";
import {
  isSqliteDatabaseAdmissionFactCurrent,
  isSqliteDatabaseAdmissionRetired,
  readSqliteDatabaseFactRevision,
  type Admission,
} from "../infra/sqlite-database-admission-record.js";
import {
  invalidateSqliteDatabaseGuards,
  peekSqliteDatabaseAdmissionRecordForPath,
  publishSqliteDatabaseGuardedFact,
  receiveSqliteDatabaseGuardNoticesFromWorkers,
  retainSqliteDatabaseAdmissionForPath,
} from "../infra/sqlite-database-admission.js";
import {
  hasOtherSqliteDatabaseGuardedWriter,
  isSqliteDatabaseGuardedEpochExhausted,
  isSqliteDatabaseGuardedFactValue,
  onSqliteDatabaseGuardInvalidated,
  readSqliteDatabaseGuardedEpoch,
  readSqliteDatabaseGuardedWriterDepth,
} from "../infra/sqlite-database-guard.js";
import { runSqliteReadOnlyOperation } from "../infra/sqlite-readonly-worker.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  CONTINUATION_CUSTODY_ROSTER_KEY,
  CONTINUATION_CUSTODY_SNAPSHOT_KEY,
  bindContinuationCustodyOwner,
  continuationCustodySessionKey,
  readContinuationCustodyOwner,
  readContinuationCustodyRoster,
  readContinuationCustodySnapshot,
  type ContinuationCustodyOwnerBinding,
  type ContinuationCustodyRoster,
  type ContinuationCustodySnapshot,
} from "./continuation-custody-presence.js";
import { resolveContinuationEngineGate } from "./continuation-engine-gate.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";

const log = createSubsystemLogger("continuation/custody");
const LOAD_RETRY_BASE_MS = 25;
const LOAD_RETRY_MAX_MS = 5_000;

type LoadOutcome = "published" | "retry" | "failed";

type Load = {
  running?: Promise<void>;
  waiters: Array<(published: boolean) => void>;
  again: boolean;
  failures: number;
};

const loads = resolveGlobalSingleton(Symbol.for("openclaw.continuationCustodyLoads"), () => ({
  env: undefined as NodeJS.ProcessEnv | undefined,
  stores: new Map<string, string>(),
  retained: new Map<string, { release(): void; isCurrent(): boolean }>(),
  running: new Map<string, Load>(),
  unsubscribe: undefined as (() => void) | undefined,
  releaseOwner: undefined as (() => void) | undefined,
}));

export type ContinuationCustodyAdmission = {
  binding: ContinuationCustodyOwnerBinding;
  published: boolean;
  close(): void;
};

function owner(): ContinuationCustodyOwnerBinding | undefined {
  return readContinuationCustodyOwner();
}

function retainRecord(location: string): Admission | undefined {
  const held = loads.retained.get(location);
  if (held && !held.isCurrent()) {
    held.release();
    loads.retained.delete(location);
  }
  if (!loads.retained.has(location)) {
    const retained = retainSqliteDatabaseAdmissionForPath(location);
    if (retained) {
      loads.retained.set(location, retained);
    }
  }
  const record = peekSqliteDatabaseAdmissionRecordForPath(location);
  return record && !isSqliteDatabaseAdmissionRetired(record) ? record : undefined;
}

function currentPayload(record: Admission | undefined, name: string): unknown {
  const fact = record?.facts.get(name);
  return record !== undefined &&
    fact !== undefined &&
    isSqliteDatabaseAdmissionFactCurrent(record, fact) &&
    isSqliteDatabaseGuardedFactValue(fact.value) &&
    fact.value.guardedEpoch === readSqliteDatabaseGuardedEpoch(record)
    ? fact.value.payload
    : undefined;
}

function hasCurrentSnapshot(location: string): boolean {
  const snapshot = readContinuationCustodySnapshot(
    currentPayload(
      peekSqliteDatabaseAdmissionRecordForPath(location),
      CONTINUATION_CUSTODY_SNAPSHOT_KEY.name,
    ),
  );
  return snapshot !== undefined && snapshot.binding.ownerId === owner()?.ownerId;
}

function hasCurrentRoster(binding: ContinuationCustodyOwnerBinding): boolean {
  const roster = readContinuationCustodyRoster(
    currentPayload(
      peekSqliteDatabaseAdmissionRecordForPath(binding.stateDbPath),
      CONTINUATION_CUSTODY_ROSTER_KEY.name,
    ),
  );
  return roster !== undefined && roster.binding.ownerId === binding.ownerId;
}

function quiescent(record: Admission): boolean {
  return (
    !hasOtherSqliteDatabaseGuardedWriter(record) &&
    readSqliteDatabaseGuardedWriterDepth(record) === 0
  );
}

function snapshotFrom(
  binding: ContinuationCustodyOwnerBinding,
  agentId: string,
  location: string,
  record: Admission,
  read: Awaited<ReturnType<typeof readStore>>,
): ContinuationCustodySnapshot {
  return {
    binding: {
      stateRoot: binding.stateRoot,
      ownerId: binding.ownerId,
      agentId,
      location,
      identity: record.identity,
      generationId: record.generationId,
    },
    openAdoptionSessions: new Set(
      read.openAdoptionSessions.map(([sessionAgent, sessionKey]) =>
        continuationCustodySessionKey(sessionAgent, sessionKey),
      ),
    ),
    adoptedTurnRunIds: new Set(read.adoptedTurnRunIds),
    liveInventoryTurnRunIds: new Set(read.liveInventoryTurnRunIds),
  };
}

function readStore(location: string, record: Admission) {
  return runSqliteReadOnlyOperation(
    location,
    { type: "continuationCustody.readStore", input: {} },
    {
      source: "canonical",
      expectedIdentity: record.physicalIdentity.key,
      expectedBirthtime: record.physicalIdentity.birthtime,
      env: loads.env ?? process.env,
    },
  );
}

async function loadStoreOnce(location: string): Promise<LoadOutcome> {
  const binding = owner();
  const agentId = loads.stores.get(location);
  if (!binding || agentId === undefined) {
    return "failed";
  }
  const record = retainRecord(location);
  if (!record) {
    return "failed";
  }
  const epoch = readSqliteDatabaseGuardedEpoch(record);
  if (isSqliteDatabaseGuardedEpochExhausted(epoch)) {
    return "failed";
  }
  if (!quiescent(record)) {
    return "retry";
  }
  const revision = readSqliteDatabaseFactRevision(record, true);
  const { generationId } = record;
  const read = await readStore(location, record);
  if (
    peekSqliteDatabaseAdmissionRecordForPath(location) !== record ||
    record.generationId !== generationId
  ) {
    return "retry";
  }
  return publishSqliteDatabaseGuardedFact(
    record,
    CONTINUATION_CUSTODY_SNAPSHOT_KEY,
    snapshotFrom(binding, agentId, location, record, read),
    {
      expectedEpoch: epoch,
      advance: false,
      ownGuardedWrites: 0,
      ownerCurrent: binding.currentOwnerId() === binding.ownerId,
      revision,
    },
  ) !== undefined
    ? "published"
    : "retry";
}

async function loadRosterOnce(): Promise<LoadOutcome> {
  const binding = owner();
  if (!binding) {
    return "failed";
  }
  const record = retainRecord(binding.stateDbPath);
  if (!record) {
    return "failed";
  }
  const epoch = readSqliteDatabaseGuardedEpoch(record);
  if (isSqliteDatabaseGuardedEpochExhausted(epoch)) {
    return "failed";
  }
  if (!quiescent(record)) {
    return "retry";
  }
  const revision = readSqliteDatabaseFactRevision(
    record,
    CONTINUATION_CUSTODY_ROSTER_KEY.schemaDependent,
  );
  const { generationId } = record;
  const read = await runSqliteReadOnlyOperation(
    binding.stateDbPath,
    { type: "continuationCustody.readRoster", input: { stateRoot: binding.stateRoot } },
    {
      source: "canonical",
      expectedIdentity: record.physicalIdentity.key,
      expectedBirthtime: record.physicalIdentity.birthtime,
      env: loads.env ?? process.env,
    },
  );
  if (
    peekSqliteDatabaseAdmissionRecordForPath(binding.stateDbPath) !== record ||
    record.generationId !== generationId
  ) {
    return "retry";
  }
  const agents = new Map<string, { location: string; engine: "sqlite" | "postgres" }>();
  for (const entry of read.agents) {
    agents.set(entry.agentId, { location: entry.location, engine: "sqlite" });
  }
  const roster: ContinuationCustodyRoster = {
    binding: {
      stateRoot: binding.stateRoot,
      ownerId: binding.ownerId,
      stateDbIdentity: record.identity,
      stateDbGenerationId: record.generationId,
    },
    agents,
  };
  const published =
    publishSqliteDatabaseGuardedFact(record, CONTINUATION_CUSTODY_ROSTER_KEY, roster, {
      expectedEpoch: epoch,
      advance: false,
      ownGuardedWrites: 0,
      ownerCurrent: binding.currentOwnerId() === binding.ownerId,
      revision,
    }) !== undefined;
  if (published) {
    const previous = new Set(loads.stores.keys());
    loads.stores.clear();
    for (const [agentId, store] of agents) {
      loads.stores.set(store.location, agentId);
    }
    for (const location of previous) {
      if (!loads.stores.has(location)) {
        loads.retained.get(location)?.release();
        loads.retained.delete(location);
      }
    }
  }
  return published ? "published" : "retry";
}

function schedule(key: string, run: () => Promise<LoadOutcome>): Promise<boolean> {
  let load = loads.running.get(key);
  if (!load) {
    load = { waiters: [], again: false, failures: 0 };
    loads.running.set(key, load);
  }
  const current = load;
  const outcome = new Promise<boolean>((resolve) => {
    current.waiters.push(resolve);
  });
  if (current.running) {
    current.again = true;
    return outcome;
  }
  const settle = (published: boolean) => {
    for (const resolve of current.waiters.splice(0)) {
      resolve(published);
    }
  };
  current.running = (async () => {
    for (;;) {
      current.again = false;
      let result: LoadOutcome = "failed";
      try {
        result = await run();
      } catch (error) {
        log.warn("continuation custody load failed", {
          store: key,
          cause: error instanceof Error ? error.name : "unknown",
        });
      }
      if (!owner() || loads.running.get(key) !== current) {
        settle(false);
        return;
      }
      if (result === "published") {
        current.failures = 0;
        if (!current.again) {
          settle(true);
          return;
        }
        continue;
      }
      if (result === "failed") {
        current.failures++;
        settle(false);
      }
      const delay = Math.min(
        LOAD_RETRY_MAX_MS,
        LOAD_RETRY_BASE_MS * 2 ** Math.min(current.failures, 8),
      );
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delay).unref?.();
      });
    }
  })().finally(() => {
    current.running = undefined;
  });
  return outcome;
}

const ROSTER = "\0roster";

function loadStaleStores(include: (location: string) => boolean): Promise<boolean> {
  return Promise.all(
    [...loads.stores.keys()]
      .filter((location) => include(location) && !hasCurrentSnapshot(location))
      .map((location) => scheduleContinuationCustodyStoreLoad(location)),
  ).then((results) => results.every(Boolean));
}

export function scheduleContinuationCustodyRosterLoad(
  include: (location: string) => boolean = () => true,
): Promise<boolean> {
  return schedule(ROSTER, loadRosterOnce).then((published) =>
    published ? loadStaleStores(include) : false,
  );
}

export function scheduleContinuationCustodyStoreLoad(location: string): Promise<boolean> {
  return schedule(location, () => loadStoreOnce(location));
}

function rosterPublished(roster: ContinuationCustodyRoster): void {
  for (const [agentId, store] of roster.agents) {
    if (!loads.stores.has(store.location)) {
      loads.stores.set(store.location, agentId);
      void scheduleContinuationCustodyStoreLoad(store.location);
    }
  }
}

function requestLoad(record: Admission): void {
  const binding = owner();
  if (!binding) {
    return;
  }
  if (peekSqliteDatabaseAdmissionRecordForPath(binding.stateDbPath) === record) {
    void scheduleContinuationCustodyRosterLoad();
    return;
  }
  for (const location of loads.stores.keys()) {
    if (peekSqliteDatabaseAdmissionRecordForPath(location) === record) {
      void scheduleContinuationCustodyStoreLoad(location);
      return;
    }
  }
}

export async function admitContinuationCustodyRoot(
  params: { env?: NodeJS.ProcessEnv; deferStore?: (location: string) => boolean } = {},
): Promise<ContinuationCustodyAdmission | undefined> {
  if (threadId !== 0) {
    throw new Error("Continuation custody admission requires the host thread");
  }
  const env = params.env ?? process.env;
  const stateRoot = resolveStateDir(env);
  const stateDbPath = resolveOpenClawStateSqlitePath(env);
  const stateOwner = captureGatewayStateOwner(stateDbPath);
  const ownerId = stateOwner?.ownerId;
  if (!stateOwner || !ownerId || stateOwner.role === "sqlite-maintenance") {
    return undefined;
  }
  const current = owner();
  if (current && current.ownerId !== ownerId) {
    throw new Error("Continuation custody is already admitted for another state owner");
  }
  const binding: ContinuationCustodyOwnerBinding = current ?? {
    stateRoot,
    stateDbPath,
    ownerId,
    currentOwnerId: stateOwner.currentOwnerId,
  };
  if (!current) {
    loads.env = env;
    bindContinuationCustodyOwner(binding, requestLoad, rosterPublished);
    receiveSqliteDatabaseGuardNoticesFromWorkers();
    loads.unsubscribe ??= onSqliteDatabaseGuardInvalidated(({ record }) => requestLoad(record));
    const onLost = () => {
      invalidateSqliteDatabaseGuards("owner-lost");
      closeContinuationCustodyAdmission();
    };
    stateOwner.signal.addEventListener("abort", onLost, { once: true });
    loads.releaseOwner = () => stateOwner.signal.removeEventListener("abort", onLost);
    if (stateOwner.signal.aborted) {
      onLost();
      return undefined;
    }
  }
  const deferStore = params.deferStore;
  const published = await scheduleContinuationCustodyRosterLoad(
    deferStore ? (location) => !deferStore(location) : undefined,
  );
  return {
    binding,
    published,
    close: closeContinuationCustodyAdmission,
  };
}

export async function admitLocalContinuationCustody(
  env: NodeJS.ProcessEnv,
): Promise<ContinuationCustodyAdmission | undefined> {
  const selection = getDatabaseEngineSelection();
  if (selection && !resolveContinuationEngineGate(selection).available) {
    return undefined;
  }
  return admitContinuationCustodyRoot({ env });
}

export async function awaitContinuationCustodyAdmission(
  params: { env?: NodeJS.ProcessEnv; locations?: Iterable<string> } = {},
): Promise<boolean> {
  const binding = owner();
  if (!binding || binding.stateRoot !== resolveStateDir(params.env ?? process.env)) {
    return false;
  }
  const wanted = params.locations
    ? new Set([...params.locations].map((location) => path.resolve(location)))
    : undefined;
  const include = wanted ? (location: string) => wanted.has(location) : () => true;
  return hasCurrentRoster(binding)
    ? loadStaleStores(include)
    : scheduleContinuationCustodyRosterLoad(include);
}

export function closeContinuationCustodyAdmission(): void {
  bindContinuationCustodyOwner(undefined);
  loads.releaseOwner?.();
  loads.releaseOwner = undefined;
  loads.unsubscribe?.();
  loads.unsubscribe = undefined;
  for (const retained of loads.retained.values()) {
    retained.release();
  }
  loads.retained.clear();
  loads.stores.clear();
  loads.running.clear();
  loads.env = undefined;
}
