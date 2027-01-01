import { sleepWithAbort } from "@openclaw/retry";
import { formatErrorMessage, toErrorObject } from "../../infra/errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import {
  GatewayDrainingError,
  retainGatewayRootWorkAdmissionContinuation,
  runOutsideGatewayRootWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { runOutsideAsyncWorkScope } from "../../shared/async-work-scope.js";
import {
  createIngressDrainOwnerId,
  deregisterLiveIngressDrainInstance,
  hasExitedIngressClaimOwner,
  INGRESS_CLAIM_LEASE_MS,
  isIngressClaimOwnedByOtherLiveProcess,
  isIngressCorruptClaimOwnedByOtherLiveProcess,
  isLiveLocalIngressClaim,
  registerLiveIngressDrainInstance,
  retainRetiredIngressClaim,
} from "./ingress-claim-owner.js";
import { createIngressWriter } from "./ingress-claim-writes.js";
import type { ChannelIngressDispatchLifecycle } from "./ingress-drain-lifecycle.js";
import {
  createIngressClaimPreparation,
  needsIngressIsolation,
  supportsIngressRecovery,
} from "./ingress-drain-preparation.js";
import {
  activeClaimKey,
  armIngressClaimRefresh,
  clearIngressClaimRefresh,
  createIngressSettleOwner,
  IngressAdoptionLostError,
  IngressReplayTimeoutError,
  isPreAdoptionState,
  resolveLaneKey,
  type ActiveHandlerState,
  type ChannelIngressDrainDispatchResult,
} from "./ingress-drain-state.js";
import {
  supersedeActiveStatesIfNeeded,
  type IngressSupersedeDecision,
} from "./ingress-drain-supersede.js";
import {
  createIngressFailureReporter,
  type IngressDeadLetterNotice,
} from "./ingress-failure-report.js";
import { IngressQueueCapDropError, resolveQueueCapDropFailure } from "./ingress-queue-cap-drop.js";
import {
  ABANDONED_INGRESS_CLAIM,
  INGRESS_RECOVERY_CAUSE_UNKNOWN,
  ISOLATED_INGRESS_REPLAY_OWNER_SUFFIX,
} from "./ingress-queue.codec.js";
import type {
  ChannelIngressQueue,
  ChannelIngressQueueClaim,
  ChannelIngressQueueRecord,
} from "./ingress-queue.types.js";
import {
  createIngressRetryPolicy,
  resolveIngressWriteRetryDelayMs,
  type IngressNonRetryableFailure,
  type IngressRetryPolicyConfig,
} from "./ingress-retry-policy.js";
export { bindIngressLifecycleToReplyOptions } from "./ingress-drain-lifecycle.js";
export { isIngressAdoptionLostError } from "./ingress-drain-state.js";

export const DEFAULT_INGRESS_ADOPTION_STALL_MS = 5 * 60 * 1000;
const INGRESS_ISOLATED_REPLAY_MAX_MS = 30_000;
export const DEFAULT_INGRESS_START_LIMIT = 32;

type DeferredLaneOccupancy = "hold" | "release";

export type CreateChannelIngressDrainOptions<
  TPayload,
  TMetadata = unknown,
  TCompletedMetadata = unknown,
> = {
  queue: ChannelIngressQueue<TPayload, TMetadata, TCompletedMetadata>;
  dispatchClaimedEvent: (
    event: ChannelIngressQueueClaim<TPayload, TMetadata>,
    lifecycle: ChannelIngressDispatchLifecycle,
  ) => Promise<ChannelIngressDrainDispatchResult | void> | ChannelIngressDrainDispatchResult | void;
  resolveNonRetryableFailure?: (err: unknown) => IngressNonRetryableFailure | null;
  onDeadLetter?: IngressDeadLetterNotice<TPayload, TMetadata>;
  omitMetadataKeysOnFailure?: readonly string[];
  shouldSupersedePending?: (
    newEvent:
      | ChannelIngressQueueRecord<TPayload, TMetadata>
      | ChannelIngressQueueClaim<TPayload, TMetadata>,
    pendingEvent: ChannelIngressQueueClaim<TPayload, TMetadata>,
  ) => IngressSupersedeDecision | Promise<IngressSupersedeDecision>;
  deriveLaneKey?: (record: ChannelIngressQueueRecord<TPayload, TMetadata>) => string | undefined;
  reconcileStoredLaneKey?: (
    record: ChannelIngressQueueRecord<TPayload, TMetadata>,
    storedLaneKey: string,
    derivedLaneKey: string,
  ) => boolean;
  getReconciliationLaneReadFilter?: (laneKey: string) => {
    laneKeyAliases?: readonly string[];
    laneKeyPrefixes?: readonly string[];
  };
  ownerId?: string;
  adoptionStallTimeoutMs?: number;
  claimLeaseMs?: number;
  deferredLaneOccupancy?: DeferredLaneOccupancy;
  retryPolicy?: IngressRetryPolicyConfig;
  now?: () => number;
  formatError?: (err: unknown) => string;
  onLog?: (message: string) => void;
  abortSignal?: AbortSignal;
  orderBy?: "received" | "id";
  receiveOrder?: (payload: TPayload) => number;
  scanLimit?: number;
  startLimit?: number;
  prioritizePending?: (record: ChannelIngressQueueRecord<TPayload, TMetadata>) => boolean;
};

export type ChannelIngressDrain = {
  recoverStaleClaims: () => Promise<number>;
  drainOnce: (options?: { shouldStop?: () => boolean }) => Promise<{ started: number }>;
  activeLaneKeys: () => ReadonlySet<string>;
  waitForIdle: () => Promise<void>;
  dispose: () => void;
};

type OwnedChannelIngressDrain = ChannelIngressDrain & {
  dispose(this: void, options: { waitForSettlements: true }): Promise<void>;
};

export function createChannelIngressDrain<
  TPayload,
  TMetadata = unknown,
  TCompletedMetadata = unknown,
>(
  options: CreateChannelIngressDrainOptions<TPayload, TMetadata, TCompletedMetadata>,
  retainOwnerUntilDispose = false,
): OwnedChannelIngressDrain {
  const { recoverStaleClaims, drainOnce, activeLaneKeys, waitForIdle, dispose } =
    createChannelIngressDrainOwner(options, retainOwnerUntilDispose);
  return { recoverStaleClaims, drainOnce, activeLaneKeys, waitForIdle, dispose };
}

type ChannelIngressDrainOwnerOptions<TPayload, TMetadata, TCompletedMetadata> = Omit<
  CreateChannelIngressDrainOptions<TPayload, TMetadata, TCompletedMetadata>,
  "dispatchClaimedEvent"
> & {
  onRetryAt?: (retryAt: number | undefined) => void;
  onClaimSettled?: () => void;
  dispatchClaimedEvent: (
    claim: ChannelIngressQueueClaim<TPayload, TMetadata>,
    lifecycle: ChannelIngressDispatchLifecycle,
    admittedLaneKey?: string,
  ) => Promise<ChannelIngressDrainDispatchResult | void> | ChannelIngressDrainDispatchResult | void;
};

type PendingIngressHold = { failures: number; retryAt: number; write?: Promise<void> };

export function createChannelIngressDrainOwner<
  TPayload,
  TMetadata = unknown,
  TCompletedMetadata = unknown,
>(
  options: ChannelIngressDrainOwnerOptions<TPayload, TMetadata, TCompletedMetadata>,
  retainOwnerUntilDispose = false,
) {
  const { queue, prioritizePending } = options;
  const ownerId = options.ownerId ?? createIngressDrainOwnerId();
  registerLiveIngressDrainInstance(ownerId);
  const adoptionStallTimeoutMs =
    options.adoptionStallTimeoutMs ?? DEFAULT_INGRESS_ADOPTION_STALL_MS;
  const claimLeaseMs = options.claimLeaseMs ?? INGRESS_CLAIM_LEASE_MS;
  const now = options.now ?? Date.now;
  const formatError = options.formatError ?? formatErrorMessage;
  const orderBy = options.orderBy ?? "received";
  const startLimit = options.startLimit ?? DEFAULT_INGRESS_START_LIMIT;
  const deferredLaneOccupancy = options.deferredLaneOccupancy ?? "hold";
  const activeByClaim = new Map<string, ActiveHandlerState<TPayload, TMetadata>>();
  const laneOwnerByKey = new Map<string, ActiveHandlerState<TPayload, TMetadata>>();
  // Keep these lanes fenced until the actual dispatch callback returns. Do
  // not run another isolated replay while a fenced callback can still crash.
  const fencedReplayLanes = new Set<string>();
  // Preserve FIFO through the recovery cohort, including a head retagged by
  // the watchdog's retry policy. This does not change normal channel priority.
  const orderedRecoveryLanes = new Set<string>();
  const isMarked = (event: ChannelIngressQueueRecord<TPayload, TMetadata>) =>
    needsIngressIsolation(event, ABANDONED_INGRESS_CLAIM);
  const laneKeyFor = (record: ChannelIngressQueueRecord<TPayload, TMetadata>) =>
    resolveLaneKey(record, options.deriveLaneKey, options.reconcileStoredLaneKey);
  let disposed = false;
  let recoveryIsolationDeadline: number | undefined;
  const recoveryWrites = supportsIngressRecovery(queue) ? queue : undefined;
  const pendingHolds = new Map<string, PendingIngressHold>();
  const isolationBudgetRemaining = () =>
    recoveryIsolationDeadline === undefined
      ? INGRESS_ISOLATED_REPLAY_MAX_MS
      : Math.max(0, recoveryIsolationDeadline - performance.now());

  const log = (message: string) => options.onLog?.(message);
  const reportFailure = createIngressFailureReporter(options.onDeadLetter, log, formatError);

  const clearStallTimer = (state: ActiveHandlerState<TPayload, TMetadata>) => {
    clearTimeout(state.stallTimer);
    state.stallTimer = undefined;
  };

  const abortActiveClaims = () => {
    if (!retainOwnerUntilDispose || disposed) {
      deregisterLiveIngressDrainInstance(ownerId);
    }
    const reason = disposed
      ? new Error("ingress-drain-disposed")
      : toErrorObject(options.abortSignal?.reason, "ingress-drain-aborted");
    for (const state of activeByClaim.values()) {
      if (state.phase === "dispatching" || state.phase === "deferred") {
        clearStallTimer(state);
        state.abortController.abort(reason);
      }
    }
  };
  if (options.abortSignal?.aborted) {
    abortActiveClaims();
  } else {
    options.abortSignal?.addEventListener("abort", abortActiveClaims, { once: true });
  }

  const removeActive = (state: ActiveHandlerState<TPayload, TMetadata>) => {
    clearStallTimer(state);
    clearIngressClaimRefresh(state);
    activeByClaim.delete(activeClaimKey(state.claim));
    options.onClaimSettled?.();
    if (laneOwnerByKey.get(state.laneKey) === state) {
      laneOwnerByKey.delete(state.laneKey);
    }
    state.occupiesLane = false;
  };

  const markLeaseReclaimed = (state: ActiveHandlerState<TPayload, TMetadata>) => {
    if (state.phase === "settled" || state.guillotined || state.superseded) {
      return;
    }
    state.guillotined = true;
    clearStallTimer(state);
    clearIngressClaimRefresh(state);
    state.abortController.abort(new Error("ingress claim lease reclaimed"));
  };

  const dropGoneClaim = (state: ActiveHandlerState<TPayload, TMetadata>) => {
    if (state.phase === "settled" || state.settlement || state.settlementFailure) {
      return;
    }
    if (state.isolatedReplay && !state.handlerFinished) {
      fencedReplayLanes.add(state.laneKey);
    }
    markLeaseReclaimed(state);
    retry.clear(state.claim.id);
    state.phase = "settled";
    removeActive(state);
  };

  const isStopped = () => disposed || options.abortSignal?.aborted === true;

  const retry = createIngressRetryPolicy(queue);
  const { completeClaimWithRetry, releaseClaim, failClaim } = createIngressWriter(options, {
    queue,
    now,
    formatError,
    log,
    isStopped,
    onTerminal: retry.clear,
  });

  const releaseState = async (
    state: ActiveHandlerState<TPayload, TMetadata>,
    releaseOptions: { lastError?: string; recordAttempt?: boolean },
  ) => {
    const neverStarted = await state.preparation?.settleNeverStarted();
    return await releaseClaim(state.claim, { ...releaseOptions, neverStarted });
  };

  const returnUnstartedClaim = (claim: ChannelIngressQueueClaim<TPayload, TMetadata>) =>
    recoveryWrites
      ? recoveryWrites.yieldClaim(claim)
      : queue.release(claim, { recordAttempt: false });

  const reportHeld = (event: ChannelIngressQueueRecord<TPayload, TMetadata>) => {
    retry.clear(event.id);
    void reportFailure(event, {
      reason: INGRESS_RECOVERY_CAUSE_UNKNOWN,
      message: "crash recovery ended before the cause was known; kept for review",
      attempt: event.attempts,
    });
  };

  const holdActiveReplay = async (
    state: ActiveHandlerState<TPayload, TMetadata>,
    hold: () => Promise<boolean>,
  ) => {
    for (let failures = 1; ; failures += 1) {
      try {
        if (await hold()) {
          reportHeld(state.claim);
        } else {
          log(`ingress drain: hold skipped for event ${state.eventId}: claim no longer owned`);
        }
        return;
      } catch (error) {
        if (isStopped()) {
          throw error;
        }
        const delayMs = resolveIngressWriteRetryDelayMs(failures);
        log(
          `ingress drain: hold write failed for event ${state.eventId}; retrying in ${delayMs}ms: ${formatError(error)}`,
        );
        await sleepWithAbort(delayMs, options.abortSignal, { ref: false });
        if (isStopped()) {
          throw error;
        }
      }
    }
  };

  const applyFailureDisposition = async (
    state: ActiveHandlerState<TPayload, TMetadata>,
    err: unknown,
  ) => {
    const { claim } = state;
    if (err instanceof GatewayDrainingError) {
      await releaseState(state, { recordAttempt: false });
      return;
    }
    const disposition = retry.failure({
      err,
      event: claim,
      formatError,
      resolveNonRetryableFailure: (failure) =>
        resolveQueueCapDropFailure(failure, options.resolveNonRetryableFailure),
      config: options.retryPolicy,
      now: now(),
    });
    if (disposition.kind === "fail") {
      state.phase = "failed";
    }
    const committed =
      disposition.kind === "fail"
        ? await failClaim(claim, disposition.reason, disposition.message)
        : await releaseState(state, { ...disposition, lastError: disposition.message });
    const displayId = claim.id.replace(/^0+(?=\d)/, "") || claim.id;
    if (!committed) {
      log(`spooled update ${displayId} settlement skipped: claim no longer owns the event`);
      return;
    }
    if (disposition.kind === "fail") {
      await reportFailure(claim, disposition);
      return;
    }
    log(`spooled update ${displayId} failed; keeping for retry: ${disposition.message}`);
  };

  const armStallWatchdog = (state: ActiveHandlerState<TPayload, TMetadata>) => {
    clearStallTimer(state);
    const isolationBudgetMs = isolationBudgetRemaining();
    const holdAtDeadline =
      state.isolatedReplay && isolationBudgetMs <= adoptionStallTimeoutMs
        ? state.preparation?.hold
        : undefined;
    state.stallTimer = setTimeout(
      () => {
        if (state.phase !== "dispatching" && state.phase !== "deferred") {
          return;
        }
        const ageMs = now() - state.startedAt;
        const displayId = state.eventId.replace(/^0+(?=\d)/, "") || state.eventId;
        const message = `Channel ingress claim→adoption stalled for event ${displayId} on lane ${state.laneKey} after ${ageMs}ms; ${holdAtDeadline ? "holding for review" : "applying retry policy"} (handler-timeout).`;
        const timeoutError = state.isolatedReplay
          ? new IngressReplayTimeoutError(message)
          : new Error(message);
        if (state.isolatedReplay && !state.handlerFinished) {
          fencedReplayLanes.add(state.laneKey);
        }
        state.guillotined = true;
        clearStallTimer(state);
        log(message);
        state.abortController.abort(timeoutError);
        void state
          .settleOnce(() =>
            holdAtDeadline
              ? holdActiveReplay(state, holdAtDeadline)
              : applyFailureDisposition(state, timeoutError),
          )
          .catch((err: unknown) => {
            log(
              `ingress drain: failed to settle stalled event ${displayId}; holding claim: ${formatError(err)}`,
            );
          });
        if (holdAtDeadline) {
          // Timers can fire just before the clock says so. Other conversations go on from here.
          recoveryIsolationDeadline = performance.now();
          options.onClaimSettled?.();
        }
      },
      state.isolatedReplay
        ? Math.min(adoptionStallTimeoutMs, isolationBudgetMs)
        : adoptionStallTimeoutMs,
    );
    state.stallTimer.unref?.();
  };

  const releaseUnadopted = async (
    state: ActiveHandlerState<TPayload, TMetadata>,
    releaseOptions: { lastError?: string; recordAttempt?: boolean },
  ) => {
    if (!isPreAdoptionState(state)) {
      return;
    }
    clearStallTimer(state);
    await state
      .settleOnce(async () => {
        await releaseState(state, releaseOptions);
      })
      .catch(() => undefined);
  };

  const readUnsettled = async (laneKey?: string) => {
    const reconciliationFilter =
      laneKey === undefined ? undefined : options.getReconciliationLaneReadFilter?.(laneKey);
    return queue.listUnsettled
      ? await queue.listUnsettled({
          orderBy,
          ...(laneKey === undefined ? {} : { laneKey }),
          ...reconciliationFilter,
        })
      : {
          pending: await queue.listPending({ limit: "all", orderBy }),
          claims: await queue.listClaims(),
        };
  };

  const createLifecycle = (
    state: ActiveHandlerState<TPayload, TMetadata>,
  ): ChannelIngressDispatchLifecycle => {
    const onFailed = (error: unknown) =>
      isPreAdoptionState(state)
        ? state.settleOnce(() => applyFailureDisposition(state, error))
        : undefined;
    return {
      abortSignal: state.abortController.signal,
      ...(state.preparation ? { queuedPreparation: state.preparation.lifecycle } : {}),
      readLaneBacklog: async (readOptions) => {
        const { pending, claims } = await readUnsettled(state.laneKey);
        const waiting = [
          ...pending.filter(
            (row) =>
              readOptions?.includeRetryBackoff || retry.delay(row, options.retryPolicy, now()) <= 0,
          ),
          ...claims.filter((claim) => {
            const active = activeByClaim.get(activeClaimKey(claim));
            return (
              !active ||
              (isPreAdoptionState(active) && (active.phase !== "deferred" || active.occupiesLane))
            );
          }),
        ];
        return waiting
          .filter((row) => row.id !== state.claim.id && laneKeyFor(row) === state.laneKey)
          .toSorted(
            (left, right) =>
              (orderBy === "received" ? left.receivedAt - right.receivedAt : 0) ||
              Buffer.compare(Buffer.from(left.id), Buffer.from(right.id)),
          );
      },
      onAdopted: async () => {
        if (state.guillotined) {
          throw new IngressAdoptionLostError("guillotined");
        }
        if (state.superseded) {
          throw new IngressAdoptionLostError("superseded");
        }
        if (state.phase === "adopted") {
          return state.settlement;
        }
        if (state.phase === "failed" || state.phase === "settled") {
          return;
        }
        state.phase = "adopted";
        clearStallTimer(state);
        await state.settleOnce(() => completeClaimWithRetry(state.claim));
      },
      onDeferred: () => {
        if (!isPreAdoptionState(state) || state.phase !== "dispatching") {
          return;
        }
        state.phase = "deferred";
        if (
          !state.isolatedReplay &&
          !orderedRecoveryLanes.has(state.laneKey) &&
          deferredLaneOccupancy === "release"
        ) {
          if (laneOwnerByKey.get(state.laneKey) === state) {
            laneOwnerByKey.delete(state.laneKey);
          }
          state.occupiesLane = false;
        }
      },
      onDeferredHeartbeat: () => {
        if (!state.isolatedReplay && isPreAdoptionState(state) && state.stallTimer) {
          armStallWatchdog(state);
        }
      },
      deferredHeartbeatIntervalMs: Math.max(1, Math.floor(adoptionStallTimeoutMs / 3)),
      onAdoptionFinalizing: () => {
        if (!isPreAdoptionState(state)) {
          return;
        }
        state.adoptionFinalizing = true;
        if (!state.isolatedReplay) {
          clearStallTimer(state);
        }
      },
      onFailed,
      onCancelled: async () => {
        await releaseUnadopted(state, { recordAttempt: false });
      },
      onAbandoned: () => releaseUnadopted(state, { lastError: "turn-abandoned" }),
      onDropped: (reason) => onFailed(new IngressQueueCapDropError(reason)),
    };
  };

  const supersedeActiveIfNeeded = async (
    candidate: ChannelIngressQueueRecord<TPayload, TMetadata>,
    laneKey: string,
  ): Promise<boolean> =>
    await supersedeActiveStatesIfNeeded({
      candidate,
      laneKey,
      activeByClaim,
      laneOwnerByKey,
      shouldSupersedePending: options.shouldSupersedePending,
      clearStallTimer,
      completeClaim: completeClaimWithRetry,
      formatError,
      log,
    });

  const runClaimed = (
    claim: ChannelIngressQueueClaim<TPayload, TMetadata>,
    laneKey: string,
    ready?: Promise<void>,
    admittedLaneKey?: string,
  ): ActiveHandlerState<TPayload, TMetadata> => {
    const abortController = new AbortController();
    const state = {
      eventId: claim.id,
      laneKey,
      claim,
      abortController,
      startedAt: now(),
      phase: "dispatching" as const,
      occupiesLane: true,
      isolatedReplay: claim.claim.ownerId.endsWith(ISOLATED_INGRESS_REPLAY_OWNER_SUFFIX),
      guillotined: false,
      superseded: false,
      task: Promise.resolve(),
      settleOnce: async () => {},
    } as ActiveHandlerState<TPayload, TMetadata>;
    state.settleOnce = createIngressSettleOwner(state, removeActive);
    if (recoveryWrites) {
      state.preparation = createIngressClaimPreparation({
        state,
        writes: recoveryWrites,
        needsIsolation: isMarked(claim) || claim.recovery?.delayedReplay === true,
        isIsolated: () =>
          state.isolatedReplay &&
          fencedReplayLanes.size === 0 &&
          [...activeByClaim.values()].every((active) => active === state),
        onClaimGone: () => dropGoneClaim(state),
        log,
        formatError,
      });
    }
    activeByClaim.set(activeClaimKey(claim), state);
    laneOwnerByKey.set(laneKey, state);
    const lifecycle = createLifecycle(state);
    if (!ready) {
      armStallWatchdog(state);
    }
    armIngressClaimRefresh(state, {
      queue,
      claimLeaseMs,
      now,
      onReclaimed: markLeaseReclaimed,
      log,
      formatError,
    });

    const releaseRootWork = retainGatewayRootWorkAdmissionContinuation();
    const handlerTask = runOutsideAsyncWorkScope(async () => {
      try {
        if (ready) {
          await ready;
          state.startedAt = now();
          armStallWatchdog(state);
        }
        if (!isPreAdoptionState(state) || isStopped()) {
          return;
        }
        const result = await (releaseRootWork
          ? options.dispatchClaimedEvent(claim, lifecycle, admittedLaneKey)
          : runOutsideGatewayRootWorkAdmission(() =>
              options.dispatchClaimedEvent(claim, lifecycle, admittedLaneKey),
            ));
        if (state.guillotined || state.superseded) {
          return;
        }
        if (result?.kind === "transferred") {
          clearStallTimer(state);
          retry.clear(claim.id);
          await state.settleOnce(async () => {});
          return;
        }
        if (result?.kind === "pending") {
          clearStallTimer(state);
          await state.settleOnce(async () => {
            await releaseState(state, { recordAttempt: false });
          });
          return;
        }
        if (disposed) {
          return;
        }
        if (
          options.abortSignal?.aborted &&
          result?.kind !== "completed" &&
          result?.kind !== "failed-retryable"
        ) {
          return;
        }
        if (state.phase === "settled" || state.phase === "adopted" || state.phase === "failed") {
          return;
        }
        if (state.guillotined || state.superseded) {
          return;
        }
        if (result?.kind === "deferred") {
          lifecycle.onDeferred();
          return;
        }
        if (result?.kind === "failed-retryable") {
          clearStallTimer(state);
          await state.settleOnce(() => applyFailureDisposition(state, result.error));
          return;
        }
        if (state.phase === "dispatching") {
          await lifecycle.onAdopted();
        }
      } catch (err) {
        if (isStopped() || state.phase === "settled") {
          return;
        }
        if (state.guillotined || state.superseded) {
          return;
        }
        if (state.phase === "adopted" || state.phase === "failed") {
          log(
            `ingress drain: terminal settlement error for event ${claim.id} while claim held: ${formatError(err)}`,
          );
          return;
        }
        clearStallTimer(state);
        await state.settleOnce(() => applyFailureDisposition(state, err));
      } finally {
        state.handlerFinished = true;
        state.preparation?.handlerFinished();
        if (state.isolatedReplay && fencedReplayLanes.delete(state.laneKey)) {
          options.onClaimSettled?.();
        }
        releaseRootWork?.();
      }
    });

    state.task = state.isolatedReplay
      ? new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            if (state.abortController.signal.reason instanceof IngressReplayTimeoutError) {
              resolve();
            }
          };
          state.abortController.signal.addEventListener("abort", onAbort, { once: true });
          void handlerTask.then(resolve, reject).finally(() => {
            state.abortController.signal.removeEventListener("abort", onAbort);
          });
        })
      : handlerTask;
    return state;
  };

  const recoverStaleClaims = async (): Promise<number> => {
    const activeLanes = new Set(laneOwnerByKey.keys());
    return await queue.recoverStaleClaims({
      staleMs: 0,
      now: now(),
      recordAbandonedAttempt: hasExitedIngressClaimOwner,
      omitMetadataKeysOnFailure: options.omitMetadataKeysOnFailure,
      shouldRecover: (claim) => {
        if (activeByClaim.has(activeClaimKey(claim))) {
          return false;
        }
        if (isLiveLocalIngressClaim(claim)) {
          return false;
        }
        return !isIngressClaimOwnedByOtherLiveProcess(claim, {
          maxAgeMs: claimLeaseMs,
          now: now(),
        });
      },
      shouldRecoverCorrupt: (claim) => {
        if (claim.laneKey && activeLanes.has(claim.laneKey)) {
          return false;
        }
        if (isLiveLocalIngressClaim(claim)) {
          return false;
        }
        return !isIngressCorruptClaimOwnedByOtherLiveProcess(claim, {
          maxAgeMs: claimLeaseMs,
          now: now(),
        });
      },
    });
  };

  const holdPendingReplay = (event: ChannelIngressQueueRecord<TPayload, TMetadata>) => {
    const previous = pendingHolds.get(event.id);
    if (!recoveryWrites || previous?.write || (previous && previous.retryAt > now())) {
      return previous;
    }
    const hold: PendingIngressHold = { failures: previous?.failures ?? 0, retryAt: 0 };
    pendingHolds.set(event.id, hold);
    hold.write = recoveryWrites
      .holdForReview(event.id)
      .then(
        (held) => {
          pendingHolds.delete(event.id);
          if (held) {
            reportHeld(event);
          }
        },
        (error: unknown) => {
          hold.failures += 1;
          const delayMs = resolveIngressWriteRetryDelayMs(hold.failures);
          hold.retryAt = now() + delayMs;
          log(
            `ingress drain: hold write failed for event ${event.id}; retrying in ${delayMs}ms: ${formatError(error)}`,
          );
        },
      )
      .finally(() => {
        hold.write = undefined;
        options.onClaimSettled?.();
      });
    return hold;
  };

  const drainOnce = async (drainOptions?: {
    shouldStop?: () => boolean;
    recoverStaleClaims?: boolean;
  }): Promise<{ started: number }> => {
    if (disposed) {
      return { started: 0 };
    }
    const shouldStop = () =>
      disposed || drainOptions?.shouldStop?.() === true || options.abortSignal?.aborted === true;

    if (drainOptions?.recoverStaleClaims !== false) {
      await recoverStaleClaims();
    }

    const { pending: listed, claims } = await readUnsettled();
    if (
      (isolationBudgetRemaining() > 0 || !recoveryWrites) &&
      ([...activeByClaim.values()].some((state) => state.isolatedReplay) ||
        claims.some((event) => event.claim.ownerId.endsWith(ISOLATED_INGRESS_REPLAY_OWNER_SUFFIX)))
    ) {
      if (recoveryIsolationDeadline !== undefined) {
        options.onRetryAt?.(now() + isolationBudgetRemaining());
      }
      return { started: 0 };
    }
    const unsettledLaneKeys = new Set([...listed, ...claims].map(laneKeyFor));
    for (const laneKey of orderedRecoveryLanes) {
      if (!unsettledLaneKeys.has(laneKey) && !fencedReplayLanes.has(laneKey)) {
        orderedRecoveryLanes.delete(laneKey);
      }
    }
    const marked = listed.filter(isMarked);
    for (const event of marked) {
      orderedRecoveryLanes.add(laneKeyFor(event));
    }
    const holdMarked =
      recoveryWrites !== undefined && isolationBudgetRemaining() === 0 && !shouldStop();
    const holdRetryTimes = (holdMarked ? marked : []).flatMap(
      (event) => holdPendingReplay(event)?.retryAt || [],
    );
    const abandonedLaneKeys = new Set(marked.map(laneKeyFor));
    if (!abandonedLaneKeys.size && !claims.some(isMarked) && !fencedReplayLanes.size) {
      recoveryIsolationDeadline = undefined;
    }
    const canReplayAlone = !activeByClaim.size && !claims.length && !fencedReplayLanes.size;
    const isolateReplays = isolationBudgetRemaining() > 0;
    const preferReplay = isolateReplays && canReplayAlone && abandonedLaneKeys.size > 0;
    const preferUnrelated = !isolateReplays && abandonedLaneKeys.size > 0;
    const receiveOrder = options.receiveOrder;
    const pending =
      receiveOrder && orderBy === "received" && listed.length > 1
        ? listed.toSorted(
            (a, b) =>
              a.receivedAt - b.receivedAt || receiveOrder(a.payload) - receiveOrder(b.payload),
          )
        : listed;
    const activeLaneKeys = new Set(laneOwnerByKey.keys());
    const claimedLaneKeys = new Set(
      claims
        .filter((claim) => {
          const state = activeByClaim.get(activeClaimKey(claim));
          return !(
            state?.phase === "deferred" &&
            !state.occupiesLane &&
            !state.settlement &&
            !state.settlementFailure &&
            !state.guillotined &&
            !state.superseded
          );
        })
        .map(laneKeyFor),
    );
    const retryDelayedLaneKeys = new Set<string>();
    const firstPendingIndexByLane = new Map<string, number>();
    const retryDelayed = new Uint8Array(pending.length);
    const currentTime = now();
    let retryAt = holdRetryTimes.length > 0 ? Math.min(...holdRetryTimes) : undefined;
    for (const [index, event] of pending.entries()) {
      const laneKey = laneKeyFor(event);
      if (retry.delay(event, options.retryPolicy, now()) > 0) {
        retryDelayed[index] = 1;
        if (!firstPendingIndexByLane.has(laneKey)) {
          retryDelayedLaneKeys.add(laneKey);
          const delay = retry.delay(event, options.retryPolicy, currentTime);
          retryAt = Math.min(retryAt ?? Infinity, currentTime + delay);
        }
      }
      if (!firstPendingIndexByLane.has(laneKey)) {
        firstPendingIndexByLane.set(laneKey, index);
      }
    }
    if (
      isolateReplays &&
      !canReplayAlone &&
      abandonedLaneKeys.size &&
      recoveryIsolationDeadline !== undefined
    ) {
      retryAt = Math.min(retryAt ?? Infinity, currentTime + isolationBudgetRemaining());
    }
    options.onRetryAt?.(retryAt);

    const blockedLaneKeys = new Set<string>([
      ...activeLaneKeys,
      ...fencedReplayLanes,
      ...claimedLaneKeys,
      ...retryDelayedLaneKeys,
      ...(isolateReplays && !canReplayAlone ? abandonedLaneKeys : []),
    ]);

    for (const event of pending) {
      if (shouldStop()) {
        break;
      }
      const laneKey = laneKeyFor(event);
      if (await supersedeActiveIfNeeded(event, laneKey)) {
        blockedLaneKeys.delete(laneKey);
      }
    }

    const candidates =
      preferReplay || preferUnrelated || prioritizePending
        ? pending
            .map(
              (event, index) =>
                [
                  index,
                  event,
                  Number(
                    (preferReplay && isMarked(event)) ||
                      (preferUnrelated && !abandonedLaneKeys.has(laneKeyFor(event))),
                  ),
                  Number(prioritizePending?.(event) ?? false),
                ] as const,
            )
            .toSorted((left, right) => right[2] - left[2] || right[3] - left[3])
        : pending.entries();
    let started = 0;
    for (const [index, event] of candidates) {
      if (shouldStop() || started >= startLimit) {
        break;
      }
      const replay =
        isMarked(event) && (recoveryWrites !== undefined || isolationBudgetRemaining() > 0);
      if (replay && (!canReplayAlone || started > 0)) {
        continue;
      }
      const selectedLaneKey = laneKeyFor(event);
      if (replay && isolationBudgetRemaining() === 0) {
        blockedLaneKeys.add(selectedLaneKey);
        if (!holdMarked) {
          options.onClaimSettled?.();
        }
        continue;
      }
      if (
        retryDelayed[index] === 1 ||
        blockedLaneKeys.has(selectedLaneKey) ||
        (orderedRecoveryLanes.has(selectedLaneKey) &&
          firstPendingIndexByLane.get(selectedLaneKey) !== index)
      ) {
        continue;
      }
      const claimLaneKey =
        event.laneKey === undefined
          ? options.deriveLaneKey?.(event)
          : options.reconcileStoredLaneKey
            ? selectedLaneKey
            : event.laneKey;
      const claimStartedAt = performance.now();
      const claimed = await queue.claim(event.id, {
        ownerId: replay ? ownerId + ISOLATED_INGRESS_REPLAY_OWNER_SUFFIX : ownerId,
        laneKey: claimLaneKey,
        isolated: replay,
      });
      if (!claimed) {
        blockedLaneKeys.add(selectedLaneKey);
        continue;
      }
      if (shouldStop()) {
        await returnUnstartedClaim(claimed);
        break;
      }
      const laneKey = laneKeyFor(claimed);
      const existing = laneOwnerByKey.get(laneKey);
      if (existing && existing.phase !== "settled") {
        if (await supersedeActiveIfNeeded(claimed, laneKey)) {
          blockedLaneKeys.delete(laneKey);
        }
        if (laneOwnerByKey.has(laneKey)) {
          await returnUnstartedClaim(claimed);
          blockedLaneKeys.add(laneKey);
          continue;
        }
      }
      if (replay) {
        recoveryIsolationDeadline ??= claimStartedAt + INGRESS_ISOLATED_REPLAY_MAX_MS;
        if (isolationBudgetRemaining() === 0) {
          await returnUnstartedClaim(claimed);
          blockedLaneKeys.add(laneKey);
          options.onClaimSettled?.();
          continue;
        }
      }
      runClaimed(claimed, laneKey);
      blockedLaneKeys.add(laneKey);
      started += 1;
      if (replay) {
        break;
      }
    }
    return { started };
  };

  const releaseStoppedClaims = async () => {
    if (!retainOwnerUntilDispose || !isStopped()) {
      throw new Error("Clean ingress release requires an already-aborted retained owner");
    }
    const states = [...activeByClaim.values()].filter(
      (state) =>
        state.phase === "dispatching" &&
        !state.adoptionFinalizing &&
        !state.settlement &&
        !state.superseded &&
        !hasSqliteWorkerOutcomeUnknown(state.settlementFailure?.error),
    );
    const results = await Promise.allSettled(
      states.map((state) => {
        state.guillotined = true;
        return state.settleOnce(async () => {
          await releaseState(state, { recordAttempt: false });
        });
      }),
    );
    const failed = results.find((result) => result.status === "rejected");
    if (failed) {
      throw failed.reason;
    }
  };

  function dispose(): void;
  function dispose(disposeOptions: { waitForSettlements: true }): Promise<void>;
  function dispose(disposeOptions?: { waitForSettlements: true }): void | Promise<void> {
    if (disposeOptions?.waitForSettlements) {
      if (!retainOwnerUntilDispose || !options.abortSignal?.aborted) {
        return Promise.reject(
          new Error("Joined ingress disposal requires an already-aborted retained owner"),
        );
      }
      return (async () => {
        for (;;) {
          const states = [...activeByClaim.values()];
          const settlements = [
            ...states.map((state) => state.settlement),
            ...[...pendingHolds.values()].map((hold) => hold.write),
          ].filter((write) => write !== undefined);
          if (settlements.length === 0) {
            const failure = states.find((state) => state.settlementFailure)?.settlementFailure;
            dispose();
            if (failure) {
              throw failure.error;
            }
            return;
          }
          await Promise.allSettled(settlements);
        }
      })();
    }
    disposed = true;
    for (const state of activeByClaim.values()) {
      if (
        state.phase === "adopted" ||
        state.phase === "failed" ||
        state.superseded ||
        (state.guillotined && state.settlementFailure !== undefined) ||
        hasSqliteWorkerOutcomeUnknown(state.settlementFailure?.error)
      ) {
        retainRetiredIngressClaim(state.claim);
      }
    }
    options.abortSignal?.removeEventListener("abort", abortActiveClaims);
    abortActiveClaims();
    const activeStates = Array.from(activeByClaim.values());
    for (const state of activeStates) {
      removeActive(state);
    }
  }

  return {
    idleOwnerId: () =>
      !disposed && activeByClaim.size === 0 && fencedReplayLanes.size === 0 ? ownerId : undefined,
    dispatchClaimed: (
      claim: ChannelIngressQueueClaim<TPayload, TMetadata>,
      ready: Promise<void>,
      admittedLaneKey?: string,
    ) => {
      runClaimed(claim, admittedLaneKey ?? laneKeyFor(claim), ready, admittedLaneKey);
    },
    releaseStoppedClaims,
    recoverStaleClaims,
    drainOnce,
    activeLaneKeys: () => new Set(laneOwnerByKey.keys()),
    waitForIdle: async () => {
      const tasks = [...activeByClaim.values()].map((state) => state.task);
      await Promise.allSettled(tasks);
    },
    dispose,
  };
}
