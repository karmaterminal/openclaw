import type { ChannelIngressDispatchLifecycle } from "./ingress-drain-lifecycle.js";
import { isPreAdoptionState, type ActiveHandlerState } from "./ingress-drain-state.js";
import type { ChannelIngressQueue, ChannelIngressQueueRecord } from "./ingress-queue.types.js";

type IngressRecoveryWrites = Required<
  Pick<
    ChannelIngressQueue<unknown>,
    "markWaiting" | "markPreparing" | "yieldClaim" | "holdForReview"
  >
>;

export type IngressClaimPreparation = {
  lifecycle: NonNullable<ChannelIngressDispatchLifecycle["queuedPreparation"]>;
  handlerFinished: () => void;
  /** Makes an unstarted claim durable as waiting, so that returning it keeps its crash marker. */
  settleBeforeRelease: () => Promise<void>;
  hold: () => Promise<boolean>;
};

export function supportsIngressRecovery<TQueue extends Partial<IngressRecoveryWrites>>(
  queue: TQueue,
): queue is TQueue & IngressRecoveryWrites {
  return Boolean(
    queue.markWaiting && queue.markPreparing && queue.yieldClaim && queue.holdForReview,
  );
}

export function needsIngressIsolation<TPayload, TMetadata>(
  event: ChannelIngressQueueRecord<TPayload, TMetadata>,
  legacyMarker: string,
): boolean {
  return event.recovery?.needsIsolation ?? event.lastError === legacyMarker;
}

/** Serializes one claim's recovery writes. Once preparation is asked for, waiting is never written. */
export function createIngressClaimPreparation<TPayload, TMetadata>(params: {
  state: ActiveHandlerState<TPayload, TMetadata>;
  writes: IngressRecoveryWrites;
  needsIsolation: boolean;
  isIsolated: () => boolean;
  onClaimGone: () => void;
  log: (message: string) => void;
  formatError: (error: unknown) => string;
}): IngressClaimPreparation {
  const { state, writes } = params;
  const { claim } = state;
  let waitingRequested = false;
  let preparingRequested = false;
  let startAllowed = false;
  let tail: Promise<unknown> = Promise.resolve();
  const serialize = <T>(write: () => Promise<T>): Promise<T> => {
    const result = tail.then(write);
    tail = result.catch(() => undefined);
    return result;
  };
  const isUnstarted = () => waitingRequested && !startAllowed;
  const canSaveWaiting = () =>
    waitingRequested && !preparingRequested && state.handlerFinished === true;
  const logWaitingFailure = (error: unknown) => {
    params.log(
      `ingress drain: waiting write failed for event ${claim.id}; still counted as preparing: ${params.formatError(error)}`,
    );
  };
  const saveWaiting = () => {
    if (!canSaveWaiting()) {
      return;
    }
    void serialize(async () => {
      if (canSaveWaiting() && isPreAdoptionState(state)) {
        await writes.markWaiting(claim);
      }
    }).catch(logWaitingFailure);
  };
  return {
    lifecycle: {
      claim,
      needsIsolation: params.needsIsolation,
      markWaiting: () => {
        waitingRequested = true;
        saveWaiting();
      },
      markPreparing: () => {
        preparingRequested = true;
        return serialize(async () => {
          if (!isPreAdoptionState(state)) {
            return false;
          }
          const current = await writes.markPreparing(claim, { isolated: params.isIsolated() });
          if (current) {
            startAllowed = true;
          } else {
            params.onClaimGone();
          }
          return current;
        });
      },
      yieldClaim: () =>
        serialize(async () => {
          if (!isPreAdoptionState(state)) {
            return false;
          }
          const yielded = await writes.yieldClaim(claim);
          params.onClaimGone();
          return yielded;
        }),
    },
    handlerFinished: saveWaiting,
    settleBeforeRelease: () =>
      serialize(async () => {
        if (params.needsIsolation && isUnstarted()) {
          await writes.markWaiting(claim);
        }
      }).catch(logWaitingFailure),
    hold: () =>
      serialize(async () => {
        if (isUnstarted() && state.handlerFinished) {
          await writes.markWaiting(claim);
        }
        return await writes.holdForReview(claim);
      }),
  };
}
