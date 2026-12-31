// The Gateway thread's way to the continuation ledger when a database engine refuses that thread.
// SQLite keeps its synchronous path; everything here goes through the agent and state workers.
import { createSessionWorkerExecutionSource } from "../config/sessions/session-worker-execution-source.js";
import { formatErrorMessage } from "../infra/errors.js";
import { scheduleSessionDelivery } from "../infra/session-delivery-queue-runtime.js";
import { enqueueSessionDelivery } from "../infra/session-delivery-queue-storage.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { ContinuationLedgerAgentOperations } from "./continuation-ledger-agent.worker.js";
import type { ContinuationLedgerStateOperations } from "./continuation-ledger-state.worker.js";
import { listOpenSessionTransitions } from "./continuation-lineage-adoption.js";
import type { WakeDeliveryAdoption } from "./continuation-lineage-adoption.js";
import type { ContinuationReplayDelivery } from "./continuation-settlement-boot.js";
import { agentEngineInput } from "./openclaw-agent-db-engine.js";
import { inspectOpenClawRegisteredAgentDatabases } from "./openclaw-agent-db-registry.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "./openclaw-agent-execution.js";
import { runOpenClawAgentWorkerWrite } from "./openclaw-agent-write-admission.js";
import { stateEngineInput } from "./openclaw-state-db-engine-input.js";
import { captureOpenClawStateWorkerContext } from "./openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "./openclaw-state-worker-store.js";

const log = createSubsystemLogger("continuation/ledger");

export type ContinuationLedgerOwner = {
  agentId: string;
  path?: string;
  env?: NodeJS.ProcessEnv;
};

/**
 * Whether the ledger can only be reached through workers. Either engine is enough: opening a
 * SQLite agent database also takes its lease in the shared state database.
 */
export function continuationLedgerNeedsWorker(): boolean {
  return agentEngineInput() !== undefined || stateEngineInput() !== undefined;
}

const READS = new Set<keyof ContinuationLedgerAgentOperations>([
  "continuation.turn.read",
  "continuation.route.read",
  "continuation.pendingActions.list",
  "continuation.delivery.holder",
]);

/** Undefined when the agent has no database. */
async function executeAgent<Key extends keyof ContinuationLedgerAgentOperations>(
  { agentId, path, env }: ContinuationLedgerOwner,
  type: Key,
  input: ContinuationLedgerAgentOperations[Key]["input"],
): Promise<{ output: ContinuationLedgerAgentOperations[Key]["output"] } | undefined> {
  const options = { agentId, ...(path ? { path } : {}), ...(env ? { env } : {}) };
  const execution = await captureOpenClawAgentDatabaseExecutionAsync(options, {}, "inherit");
  try {
    const source = createSessionWorkerExecutionSource(
      () => execution.assertCurrent(),
      "The agent changed while its continuation ledger was in use.",
    );
    const run = () =>
      execution.runExisting(source, async (worker) => ({
        output: await worker.execute({ type, input }),
      }));
    return READS.has(type) ? await run() : await runOpenClawAgentWorkerWrite(options, run);
  } finally {
    await execution.release();
  }
}

async function requireAgent<Key extends keyof ContinuationLedgerAgentOperations>(
  owner: ContinuationLedgerOwner,
  type: Key,
  input: ContinuationLedgerAgentOperations[Key]["input"],
): Promise<ContinuationLedgerAgentOperations[Key]["output"]> {
  const result = await executeAgent(owner, type, input);
  if (!result) {
    throw new Error(`Agent "${owner.agentId}" has no database for its continuation ledger`);
  }
  return result.output;
}

function executeState<Key extends keyof ContinuationLedgerStateOperations>(
  type: Key,
  input: ContinuationLedgerStateOperations[Key]["input"],
  env: NodeJS.ProcessEnv,
): Promise<ContinuationLedgerStateOperations[Key]["output"]> {
  const context = captureOpenClawStateWorkerContext({ env });
  const assertCurrent = () => context.admission.assertCurrent();
  return runOpenClawStateWorkerOperation(context, (scope) => scope.execute({ type, input }), {
    assertCurrent,
  });
}

export async function readContinuationTurn(owner: ContinuationLedgerOwner, turnRunId: string) {
  return (await executeAgent(owner, "continuation.turn.read", turnRunId))?.output;
}

/** An unknown agent is looked up in every agent database, as the synchronous path does. */
export async function hasContinuationRouteBlockInWorker(route: {
  agentId?: string;
  sessionKey?: string;
  turnRunId?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<boolean> {
  const { agentId, sessionKey, turnRunId, env } = route;
  if (!sessionKey && !turnRunId) {
    return false;
  }
  const owners = agentId ? [{ agentId, env }] : await listContinuationLedgerOwners(env);
  for (const owner of owners) {
    const read = await executeAgent(owner, "continuation.route.read", {
      agentId: owner.agentId,
      sessionKey,
      turnRunId,
    });
    if (read?.output) {
      return true;
    }
  }
  return false;
}

export function claimContinuationEffectInWorker(
  owner: ContinuationLedgerOwner,
  input: ContinuationLedgerAgentOperations["continuation.effect.claim"]["input"],
) {
  return requireAgent(owner, "continuation.effect.claim", input);
}

export function finishContinuationEffectInWorker(
  owner: ContinuationLedgerOwner,
  input: ContinuationLedgerAgentOperations["continuation.effect.finish"]["input"],
): Promise<boolean> {
  return requireAgent(owner, "continuation.effect.finish", input);
}

export function promoteContinuationTurnInWorker(owner: ContinuationLedgerOwner, turnRunId: string) {
  return requireAgent(owner, "continuation.turn.promote", { turnRunId });
}

export function settleContinuationTurnInWorker(
  owner: ContinuationLedgerOwner,
  input: ContinuationLedgerAgentOperations["continuation.turn.settle"]["input"],
) {
  return requireAgent(owner, "continuation.turn.settle", input);
}

export async function handBackContinuationTurnInWorker(
  owner: ContinuationLedgerOwner,
  turnRunId: string,
): Promise<ContinuationReplayDelivery[]> {
  const input = { turnRunId, now: Date.now() };
  return (await executeAgent(owner, "continuation.turn.handBack", input))?.output ?? [];
}

export async function readContinuationDeliveryHolderInWorker(
  owner: ContinuationLedgerOwner,
  input: ContinuationLedgerAgentOperations["continuation.delivery.holder"]["input"],
): Promise<ContinuationLedgerAgentOperations["continuation.delivery.holder"]["output"]> {
  return (await executeAgent(owner, "continuation.delivery.holder", input))?.output ?? null;
}

/** A turn waits for its adoption, so these pauses stay short. */
const ADOPTION_RETRY_PAUSES_MS = [100, 500];

/**
 * Records that a turn owns these wakes and returns the queue rows it now owns. The agent database
 * decides. A commit whose answer was lost is asked again: the same turn gets the same answer.
 */
export async function adoptContinuationWakesInWorker(
  owner: ContinuationLedgerOwner,
  adoption: Omit<WakeDeliveryAdoption, "ownerHead">,
): Promise<Set<string>> {
  const env = owner.env ?? process.env;
  const { agentId, sessionKey, now } = adoption;
  const ownerHead = await executeState("continuation.ownerHead.read", { agentId, sessionKey }, env);
  const adopt = () => executeAgent(owner, "continuation.wake.adopt", { ...adoption, ownerHead });
  let answer = adopt();
  for (const pauseMs of ADOPTION_RETRY_PAUSES_MS) {
    answer = answer.catch(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, pauseMs);
      });
      return await adopt();
    });
  }
  const adopted = await answer;
  const rows = adopted?.output ?? [];
  if (rows.length > 0) {
    const receipts = rows.map(({ receipt }) => receipt);
    try {
      await executeState("continuation.adoption.project", { receipts, now }, env);
    } catch (error) {
      // Only a copy for the shared database failed. The turn owns these returns all the same.
      log.warn(
        `[continuation:wake-adoption-copy-failed] session=${sessionKey} run=${adoption.turnRunId} error=${formatErrorMessage(error)}`,
      );
    }
  }
  return new Set(rows.map(({ deliveryId }) => deliveryId));
}

export async function nextContinuationBootEpochInWorker(env: NodeJS.ProcessEnv): Promise<number> {
  return await executeState("continuation.bootEpoch.next", { now: Date.now() }, env);
}

/** Every agent database this Gateway knows, one of an older schema included: none may be missed. */
export async function listContinuationLedgerOwners(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ContinuationLedgerOwner[]> {
  const entries = await inspectOpenClawRegisteredAgentDatabases({
    env,
    includeIncompatibleSchemaVersions: true,
  });
  return entries.map(({ agentId, path }) => ({ agentId, path, env }));
}

/**
 * Fences the turns a dead Gateway left in one agent database, then queues again what they
 * provably never sent. The queue keys are stable, so a boot that dies in between repeats safely.
 */
export async function fenceContinuationAgentAtBootInWorker(
  owner: ContinuationLedgerOwner,
  currentBootEpoch: number,
): Promise<void> {
  const fenced = await executeAgent(owner, "continuation.boot.fence", {
    currentBootEpoch,
    openTransitionIntents: listOpenSessionTransitions(),
    now: Date.now(),
  });
  for (const delivery of fenced?.output ?? []) {
    await enqueueContinuationReplayDelivery(delivery, owner.env);
  }
}

/** A running Gateway delivers the row now; before that runtime starts, its recovery does. */
export async function enqueueContinuationReplayDelivery(
  delivery: ContinuationReplayDelivery,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const context = captureOpenClawStateWorkerContext({ env });
  const id = await enqueueSessionDelivery(
    { kind: "systemEvent", ...delivery, awaitPromptAdoption: true },
    context,
  );
  await scheduleSessionDelivery(id, context);
}

export async function reelectInterruptedObligationInWorker(
  owner: ContinuationLedgerOwner,
  input: ContinuationLedgerAgentOperations["continuation.obligation.reelect"]["input"],
) {
  const { delivery, ...result } = await requireAgent(
    owner,
    "continuation.obligation.reelect",
    input,
  );
  if (delivery) {
    await enqueueContinuationReplayDelivery(delivery, owner.env);
  }
  return result;
}

export function disposeContinuationOperationInWorker(
  owner: ContinuationLedgerOwner,
  input: ContinuationLedgerAgentOperations["continuation.operation.dispose"]["input"],
) {
  return requireAgent(owner, "continuation.operation.dispose", input);
}

export async function listPendingBlockedActionsInWorker(
  owner: ContinuationLedgerOwner,
  input: ContinuationLedgerAgentOperations["continuation.pendingActions.list"]["input"],
) {
  return (await executeAgent(owner, "continuation.pendingActions.list", input))?.output ?? [];
}

export function beginSessionTransitionInWorker(
  owner: ContinuationLedgerOwner,
  input: ContinuationLedgerAgentOperations["continuation.transition.begin"]["input"],
): Promise<void> {
  return requireAgent(owner, "continuation.transition.begin", input);
}

export function finishSessionTransitionInWorker(
  owner: ContinuationLedgerOwner,
  input: ContinuationLedgerAgentOperations["continuation.transition.finish"]["input"],
): Promise<boolean> {
  return requireAgent(owner, "continuation.transition.finish", input);
}
