import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  readContinuationDeliveryHolder,
  type ContinuationDeliveryHolder,
} from "./continuation-carry.js";
import { ContinuationEffectBlockedError } from "./continuation-effect-blocked-error.js";
import {
  recordContinuationEffectOutcome,
  recordContinuationEffectTimeoutBarrier,
  type ClaimContinuationEffectResult,
  type ContinuationEffectKind,
} from "./continuation-effect-ledger.js";
import {
  claimContinuationEffectInWorker,
  continuationLedgerNeedsWorker,
  enqueueContinuationReplayDelivery,
  finishContinuationEffectInWorker,
  handBackContinuationTurnInWorker,
  hasContinuationRouteBlockInWorker,
  promoteContinuationTurnInWorker,
  readContinuationDeliveryHolderInWorker,
  readContinuationTurn,
  settleContinuationTurnInWorker,
} from "./continuation-ledger-store.js";
import {
  claimContinuationTurnEffect,
  type ContinuationTurnEffectClaim,
} from "./continuation-owner-decisions.js";
import { hasContinuationRouteBlock } from "./continuation-route-block.js";
import {
  handBackUndispatchedContinuationTurn,
  promoteAdoptedTurnStagedInputsToUncertain,
  settleAdoptedContinuationTurnOnFinish,
} from "./continuation-settlement-boot.js";
import {
  getActiveContinuationTurnContext,
  runWithContinuationTurnContext,
  type ContinuationTurnExecutionContext,
} from "./continuation-turn-context-store.js";
import { readAdoptedContinuationTurn } from "./continuation-turn-read.js";
import { openOpenClawAgentDatabase } from "./openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "./openclaw-agent-db.paths.js";

const log = createSubsystemLogger("continuation/ledger");

export type ContinuationRouteHint = {
  agentId?: string;
  sessionKey?: string;
  turnRunId?: string;
  env?: NodeJS.ProcessEnv;
};

function tryOpenExistingAgentDb(
  agentId: string | undefined,
  env?: NodeJS.ProcessEnv,
): DatabaseSync | undefined {
  if (!agentId) {
    return undefined;
  }
  const effectiveEnv = env ?? process.env;
  const dbPath = resolveOpenClawAgentSqlitePath({ agentId, env: effectiveEnv });
  if (!fs.existsSync(dbPath)) {
    return undefined;
  }
  // SAFETY: SQLite continuation custody operates only on SQLite database connections.
  return openOpenClawAgentDatabase({ agentId, env: effectiveEnv }).db as DatabaseSync;
}

function resolveAdoptedContinuationTurnContext(
  hint: ContinuationRouteHint,
): ContinuationTurnExecutionContext | undefined {
  const db = tryOpenExistingAgentDb(hint.agentId, hint.env);
  if (!db) {
    return undefined;
  }
  const turn = hint.turnRunId ? readAdoptedContinuationTurn(db, hint.turnRunId) : undefined;
  return turn && hint.turnRunId
    ? {
        db,
        turnRunId: hint.turnRunId,
        entryIds: turn.entryIds,
        rootEntryIds: turn.rootEntryIds,
        frozenContextEntryIds: turn.entryIds,
      }
    : undefined;
}

async function runWithWorkerContinuationTurnContext<T>(
  { agentId, turnRunId, env }: ContinuationRouteHint,
  fn: () => T,
): Promise<Awaited<T>> {
  const owner = agentId ? { agentId, env } : undefined;
  const turn = owner && turnRunId ? await readContinuationTurn(owner, turnRunId) : undefined;
  if (!owner || !turnRunId || !turn) {
    return await fn();
  }
  const ctx: ContinuationTurnExecutionContext = {
    worker: { owner, fenced: turn.fenced },
    turnRunId,
    entryIds: turn.entryIds,
    rootEntryIds: turn.rootEntryIds,
    frozenContextEntryIds: turn.entryIds,
  };
  return await runWithContinuationTurnContext(ctx, fn);
}

function hasAdoptedEntryOrLiveInventoryWithoutContext(
  hint: ContinuationRouteHint | undefined,
): boolean {
  if (!hint) {
    return false;
  }
  const candidateAgentIds: string[] = [];
  if (hint.agentId) {
    candidateAgentIds.push(hint.agentId);
  } else {
    const effectiveEnv = hint.env ?? process.env;
    const samplePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: effectiveEnv });
    const agentsDir = path.dirname(path.dirname(path.dirname(samplePath)));
    if (fs.existsSync(agentsDir)) {
      for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          candidateAgentIds.push(entry.name);
        }
      }
    }
    if (candidateAgentIds.length === 0) {
      candidateAgentIds.push("main");
    }
  }
  for (const agentId of candidateAgentIds) {
    const db = tryOpenExistingAgentDb(agentId, hint.env);
    if (!db) {
      continue;
    }
    if (
      hasContinuationRouteBlock(db, {
        agentId,
        sessionKey: hint.sessionKey,
        turnRunId: hint.turnRunId,
      })
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Queue rows that a turn of this process set out to take and has not acknowledged. While the model
 * has not been started on a return, this tells a live turn from one that died with its process.
 */
const unacknowledgedReturns = new Set<string>();

export function expectContinuationReturnAdoption(deliveryIds: readonly string[]): void {
  for (const deliveryId of deliveryIds) {
    unacknowledgedReturns.add(deliveryId);
  }
}

export function forgetContinuationReturnAdoption(deliveryId: string): void {
  unacknowledgedReturns.delete(deliveryId);
}

export function resetContinuationReturnAdoptionsForTest(): void {
  unacknowledgedReturns.clear();
}

/**
 * Whether the return of this queue row is in other hands, so handing it out would repeat it. A return
 * whose turn was cut off counts too: the session's history holds it, and the start resumes that run.
 */
export async function isContinuationReturnTaken(
  owner: { agentId: string; env?: NodeJS.ProcessEnv },
  delivery: { sessionKey: string; deliveryId: string },
): Promise<boolean> {
  let holder: ContinuationDeliveryHolder | null;
  if (continuationLedgerNeedsWorker()) {
    holder = await readContinuationDeliveryHolderInWorker(owner, delivery);
  } else {
    const db = tryOpenExistingAgentDb(owner.agentId, owner.env);
    holder = db ? readContinuationDeliveryHolder(db, delivery) : null;
  }
  return (
    holder === "carry" ||
    holder === "dispatched" ||
    (holder === "undispatched" && unacknowledgedReturns.has(delivery.deliveryId))
  );
}

/** Answers with a promise when the turn has to be read by the agent's worker. */
export function runWithAdoptedContinuationTurnContext<T>(
  hint: ContinuationRouteHint,
  fn: () => T,
): T | Promise<Awaited<T>> {
  const existing = getActiveContinuationTurnContext();
  if (existing) {
    return fn();
  }
  if (continuationLedgerNeedsWorker()) {
    // Without a run there is no adopted turn to find, so nothing has to wait for the worker.
    return hint.turnRunId ? runWithWorkerContinuationTurnContext(hint, fn) : fn();
  }
  const resolved = resolveAdoptedContinuationTurnContext(hint);
  if (!resolved) {
    return fn();
  }
  return runWithContinuationTurnContext(resolved, fn);
}

/**
 * What this process knows of a turn that holds returns: the model saw them and the ledger has not
 * settled them yet, or the turn gave them back.
 */
const adoptedTurns = new Map<string, "dispatched" | "handed_back">();

/**
 * Runs a turn under what it adopted. The model must not see those returns before the ledger says
 * they were dispatched, so a turn that cannot read or record it ends here and gives them back.
 */
export async function runAdoptedContinuationTurn<T>(
  hint: ContinuationRouteHint,
  run: () => Promise<T>,
  readOutcome: (result: T) => ContinuationTurnOutcome,
): Promise<T> {
  const { turnRunId } = hint;
  if (turnRunId && adoptedTurns.get(turnRunId) === "handed_back") {
    // Another attempt of the same run would show the model a return that comes again.
    throw new Error("This turn gave its continuation returns back and cannot run again");
  }
  let started = false;
  try {
    return await runWithAdoptedContinuationTurnContext(hint, async () => {
      const ctx = getActiveContinuationTurnContext();
      if (!ctx) {
        started = true;
        return await run();
      }
      await promoteActiveContinuationTurn(ctx);
      adoptedTurns.set(ctx.turnRunId, "dispatched");
      started = true;
      try {
        const result = await run();
        await settleActiveContinuationTurn(ctx, readOutcome(result));
        return result;
      } catch (error) {
        await settleActiveContinuationTurn(ctx, { runTerminal: false });
        throw error;
      }
    });
  } catch (error) {
    // An earlier attempt of the run may have shown them to the model; its settlement decides then.
    if (!started && turnRunId && !adoptedTurns.has(turnRunId)) {
      adoptedTurns.set(turnRunId, "handed_back");
      await handBackContinuationTurn(hint);
    }
    throw error;
  }
}

type ContinuationEffectParams = {
  effectKind: ContinuationEffectKind;
  conflictScopeKey: string;
  payload: unknown;
  egressIdempotencyKey?: string | null;
  invocationHandle?: { invocationKey?: string };
  routeHint?: ContinuationRouteHint;
  routeClearance?: { isCurrent: () => boolean };
  now?: number;
};

export type ContinuationEffectClaim = {
  opId: string;
  invocationKey: string;
  db?: DatabaseSync;
  worker?: NonNullable<ContinuationTurnExecutionContext["worker"]>;
};

/** A claim a worker committed ahead of the boundary where the effect starts. */
export type PreparedContinuationEffect = {
  claim: ContinuationEffectClaim | undefined;
  started: boolean;
};

function describeEffectClaim(
  ctx: ContinuationTurnExecutionContext,
  params: ContinuationEffectParams,
): ContinuationTurnEffectClaim {
  return {
    turnRunId: ctx.turnRunId,
    entryIds: ctx.entryIds,
    rootEntryIds: ctx.rootEntryIds,
    frozenContextEntryIds: ctx.frozenContextEntryIds,
    pendingActionId: ctx.pendingActionId ?? null,
    effectKind: params.effectKind,
    conflictScopeKey: params.conflictScopeKey,
    payloadJson:
      typeof params.payload === "string" ? params.payload : JSON.stringify(params.payload ?? {}),
    egressIdempotencyKey: params.egressIdempotencyKey ?? null,
    existingInvocationKey:
      ctx.invocationHandle?.invocationKey ??
      params.invocationHandle?.invocationKey ??
      ctx.existingInvocationKey ??
      null,
    now: params.now ?? Date.now(),
  };
}

function admitEffectClaim(
  ctx: ContinuationTurnExecutionContext,
  params: ContinuationEffectParams,
  result: ClaimContinuationEffectResult,
): { opId: string; invocationKey: string } {
  if (!result.admitted) {
    throw new ContinuationEffectBlockedError(result);
  }
  const activeHandle = ctx.invocationHandle ?? params.invocationHandle;
  if (activeHandle && !activeHandle.invocationKey) {
    activeHandle.invocationKey = result.invocationKey;
  }
  return { opId: result.opId, invocationKey: result.invocationKey };
}

/**
 * Commits a claim through the agent's worker, before the synchronous boundary where the effect
 * starts. The caller repeats its own checks after this and hands the result to
 * `claimActiveContinuationEffect` at that boundary; `releaseUnstartedContinuationEffect` closes it
 * when the effect never started. SQLite claims at the boundary itself and gets undefined here.
 */
export async function prepareActiveContinuationEffect(
  params: ContinuationEffectParams,
): Promise<PreparedContinuationEffect | undefined> {
  if (!continuationLedgerNeedsWorker()) {
    return undefined;
  }
  const ctx = getActiveContinuationTurnContext();
  if (!ctx) {
    if (params.routeHint && (await hasContinuationRouteBlockInWorker(params.routeHint))) {
      throw new ContinuationEffectBlockedError({ reason: "missing_continuation_context" });
    }
    return { claim: undefined, started: false };
  }
  const { worker } = ctx;
  if (!worker) {
    throw new Error("An adopted continuation turn lost its ledger owner");
  }
  if (worker.fenced) {
    throw new ContinuationEffectBlockedError({ reason: "turn_fenced" });
  }
  const result = await claimContinuationEffectInWorker(
    worker.owner,
    describeEffectClaim(ctx, params),
  );
  return { claim: { ...admitEffectClaim(ctx, params, result), worker }, started: false };
}

/** Closes a prepared claim whose effect never started: it needed nothing, so it proves nothing. */
export async function releaseUnstartedContinuationEffect(
  prepared: PreparedContinuationEffect | undefined,
): Promise<void> {
  const claim = prepared?.started ? undefined : prepared?.claim;
  if (!claim?.worker) {
    return;
  }
  try {
    await finishContinuationEffectInWorker(claim.worker.owner, {
      opId: claim.opId,
      outcome: "not_required",
      now: Date.now(),
    });
  } catch (error) {
    // The claim stays open, which only makes a later settlement more careful.
    claim.worker.fenced = true;
    log.warn(
      `[continuation:effect-release-failed] op=${claim.opId} error=${formatErrorMessage(error)}`,
    );
  }
}

export function claimActiveContinuationEffect(
  params: ContinuationEffectParams & { prepared?: PreparedContinuationEffect },
): ContinuationEffectClaim | undefined {
  if (continuationLedgerNeedsWorker()) {
    const { prepared } = params;
    if (!prepared) {
      throw new Error("A continuation effect must be prepared before its boundary");
    }
    if (prepared.claim?.worker?.fenced) {
      throw new ContinuationEffectBlockedError({ reason: "turn_fenced" });
    }
    prepared.started = true;
    return prepared.claim;
  }
  const ctx = getActiveContinuationTurnContext();
  if (!ctx) {
    if (
      !params.routeClearance?.isCurrent() &&
      hasAdoptedEntryOrLiveInventoryWithoutContext(params.routeHint)
    ) {
      throw new ContinuationEffectBlockedError({ reason: "missing_continuation_context" });
    }
    return undefined;
  }
  const db = requireTurnDatabase(ctx);
  const result = claimContinuationTurnEffect(db, describeEffectClaim(ctx, params));
  return { ...admitEffectClaim(ctx, params, result), db };
}

/**
 * Claims an effect whose start needs no synchronous boundary of its own. `assertCurrent` runs
 * after the claim, so nothing the claim waited for goes unnoticed.
 */
export async function openContinuationEffect(
  params: ContinuationEffectParams,
  assertCurrent?: () => void,
): Promise<ContinuationEffectClaim | undefined> {
  const prepared = await prepareActiveContinuationEffect(params);
  try {
    assertCurrent?.();
    return claimActiveContinuationEffect({ ...params, prepared });
  } catch (error) {
    await releaseUnstartedContinuationEffect(prepared);
    throw error;
  }
}

function requireTurnDatabase(ctx: ContinuationTurnExecutionContext): DatabaseSync {
  if (!ctx.db) {
    throw new Error("An adopted continuation turn lost its agent database");
  }
  return ctx.db;
}

/** Answers with a promise when a worker commits the outcome; the caller waits for it. */
export function completeActiveContinuationEffect(
  claim: ContinuationEffectClaim | undefined,
  outcome: "confirmed_succeeded" | "confirmed_failed",
): Promise<void> | undefined {
  if (claim?.worker) {
    return finishWorkerEffect(claim.worker, claim.opId, outcome);
  }
  if (claim?.db) {
    recordContinuationEffectOutcome(claim.db, { opId: claim.opId, outcome, now: Date.now() });
  }
  return undefined;
}

/** Answers with a promise when a worker commits the barrier; the caller waits for it. */
export function recordActiveContinuationTimeoutBarrier(
  claim: ContinuationEffectClaim | undefined,
): Promise<void> | undefined {
  if (claim?.worker) {
    return finishWorkerEffect(claim.worker, claim.opId, "registered_unknown");
  }
  if (claim?.db) {
    recordContinuationEffectTimeoutBarrier(claim.db, { opId: claim.opId, now: Date.now() });
  }
  return undefined;
}

async function finishWorkerEffect(
  worker: NonNullable<ContinuationEffectClaim["worker"]>,
  opId: string,
  outcome: "confirmed_succeeded" | "confirmed_failed" | "registered_unknown",
): Promise<void> {
  try {
    await finishContinuationEffectInWorker(worker.owner, { opId, outcome, now: Date.now() });
  } catch (error) {
    // The effect has already happened, so its own result stands. The ledger keeps the outcome
    // open, which settles the turn as interrupted, and this turn starts no other effect.
    worker.fenced = true;
    log.warn(
      `[continuation:effect-outcome-unrecorded] op=${opId} error=${formatErrorMessage(error)}`,
    );
  }
}

/** Marks the turn's adopted inputs as dispatched, before the model can see them. */
export async function promoteActiveContinuationTurn(
  ctx: ContinuationTurnExecutionContext,
): Promise<void> {
  if (ctx.worker) {
    await promoteContinuationTurnInWorker(ctx.worker.owner, ctx.turnRunId);
    return;
  }
  promoteAdoptedTurnStagedInputsToUncertain(requireTurnDatabase(ctx), {
    turnRunId: ctx.turnRunId,
  });
}

type ContinuationTurnOutcome = { runTerminal: boolean; terminalError?: boolean };

export async function settleActiveContinuationTurn(
  ctx: ContinuationTurnExecutionContext,
  { runTerminal, terminalError }: ContinuationTurnOutcome,
): Promise<void> {
  const settlement = { turnRunId: ctx.turnRunId, runTerminal, terminalError };
  if (ctx.worker) {
    await settleWorkerTurn(ctx.worker, settlement, SETTLEMENT_RETRY_MIN_MS);
    return;
  }
  settleAdoptedContinuationTurnOnFinish(requireTurnDatabase(ctx), settlement);
  adoptedTurns.delete(ctx.turnRunId);
}

const SETTLEMENT_RETRY_MIN_MS = 1_000;
const SETTLEMENT_RETRY_MAX_MS = 60_000;

/**
 * The turn is over, so an unreachable database must not change its result. Until it is settled the
 * session refuses effects outside a turn, so this keeps trying; a restart settles it at boot.
 */
async function settleWorkerTurn(
  worker: NonNullable<ContinuationTurnExecutionContext["worker"]>,
  settlement: ContinuationTurnOutcome & { turnRunId: string },
  retryMs: number,
): Promise<void> {
  try {
    await settleContinuationTurnInWorker(worker.owner, settlement);
    adoptedTurns.delete(settlement.turnRunId);
  } catch (error) {
    worker.fenced = true;
    log.warn(
      `[continuation:turn-settlement-failed] run=${settlement.turnRunId} retryMs=${retryMs} error=${formatErrorMessage(error)}`,
    );
    const retry = setTimeout(
      () =>
        void settleWorkerTurn(worker, settlement, Math.min(retryMs * 2, SETTLEMENT_RETRY_MAX_MS)),
      retryMs,
    );
    retry.unref?.();
  }
}

/**
 * The turn ended before the model saw what it adopted, so those returns are due again. Without an
 * answer from the database this keeps trying; a restart hands them back at boot.
 */
async function handBackContinuationTurn(
  hint: ContinuationRouteHint,
  retryMs = SETTLEMENT_RETRY_MIN_MS,
): Promise<void> {
  const { agentId, turnRunId, env } = hint;
  if (!agentId || !turnRunId) {
    return;
  }
  try {
    const deliveries = continuationLedgerNeedsWorker()
      ? await handBackContinuationTurnInWorker({ agentId, env }, turnRunId)
      : handBackTurnInSqlite(agentId, turnRunId, env);
    for (const delivery of deliveries) {
      await enqueueContinuationReplayDelivery(delivery, env);
    }
    if (deliveries.length > 0) {
      log.info(
        `[continuation:turn-handed-back] run=${turnRunId} returns=${deliveries.length}: the turn ended before the model saw them`,
      );
    }
  } catch (error) {
    log.warn(
      `[continuation:turn-hand-back-failed] run=${turnRunId} retryMs=${retryMs} error=${formatErrorMessage(error)}`,
    );
    const retry = setTimeout(
      () => void handBackContinuationTurn(hint, Math.min(retryMs * 2, SETTLEMENT_RETRY_MAX_MS)),
      retryMs,
    );
    retry.unref?.();
  }
}

function handBackTurnInSqlite(agentId: string, turnRunId: string, env?: NodeJS.ProcessEnv) {
  const db = tryOpenExistingAgentDb(agentId, env);
  return db ? handBackUndispatchedContinuationTurn(db, { turnRunId, now: Date.now() }) : [];
}

/**
 * Behind a worker the write transaction reads the ledger itself; here only the fence this
 * Gateway already knows of can stop the turn early.
 */
export function assertActiveContinuationTurnNotFenced(routeHint?: ContinuationRouteHint): void {
  const ctx = getActiveContinuationTurnContext();
  if (continuationLedgerNeedsWorker()) {
    if (ctx?.worker?.fenced) {
      throw new ContinuationEffectBlockedError({ reason: "turn_fenced" });
    }
    return;
  }
  if (!ctx) {
    if (hasAdoptedEntryOrLiveInventoryWithoutContext(routeHint)) {
      throw new ContinuationEffectBlockedError({ reason: "missing_continuation_context" });
    }
    return;
  }
  const fenced = requireTurnDatabase(ctx)
    .prepare(`SELECT 1 FROM agent_fenced_turns WHERE turn_run_id = ?`)
    .get(ctx.turnRunId);
  if (fenced) {
    throw new ContinuationEffectBlockedError({ reason: "turn_fenced" });
  }
}
