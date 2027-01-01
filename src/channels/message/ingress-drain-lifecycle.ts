import type {
  FollowupQueueDisposition,
  TurnAdoptionLifecycle,
} from "../../auto-reply/get-reply-options.types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { diagnosticLogger } from "../../logging/diagnostic-runtime.js";
import { retryIngressClaimWrite } from "./ingress-claim-writes.js";
import { IngressQueueBackpressureError } from "./ingress-queue-cap-drop.js";
import type {
  ChannelIngressQueueClaimRef,
  ChannelIngressQueueRecord,
} from "./ingress-queue.types.js";

export type ChannelIngressDispatchLifecycle = {
  abortSignal: AbortSignal;
  queuedPreparation?: NonNullable<TurnAdoptionLifecycle["queuedPreparation"]> & {
    claim: ChannelIngressQueueClaimRef;
  };
  readLaneBacklog?: (options?: {
    includeRetryBackoff?: boolean;
  }) => Promise<readonly ChannelIngressQueueRecord<unknown>[]>;
  onAdopted: () => void | Promise<void>;
  onDeferred: () => void;
  onDeferredHeartbeat?: () => void;
  deferredHeartbeatIntervalMs?: number;
  onAdoptionFinalizing: () => void;
  onFailed?: (error: unknown) => void | Promise<void>;
  onCancelled?: () => void | Promise<void>;
  onAbandoned: () => void | Promise<void>;
  onDropped?: (reason: FollowupQueueDisposition) => void | Promise<void>;
};

export function bindIngressLifecycleToReplyOptions(lifecycle: ChannelIngressDispatchLifecycle): {
  turnAdoptionLifecycle: Omit<
    ChannelIngressDispatchLifecycle,
    "onAdoptionFinalizing" | "onFailed" | "onCancelled" | "readLaneBacklog" | "queuedPreparation"
  > &
    Pick<TurnAdoptionLifecycle, "onBackpressure" | "queuedPreparation"> & {
      admission: "exclusive";
    };
} {
  const preparation = lifecycle.queuedPreparation;
  return {
    turnAdoptionLifecycle: {
      admission: "exclusive",
      queuedPreparation: preparation && {
        eventId: preparation.claim.id,
        needsIsolation: preparation.needsIsolation,
        markWaiting: () => preparation.markWaiting?.(),
        markPreparing: () => preparation.markPreparing(),
        yieldClaim: () =>
          retryIngressClaimWrite({
            claim: preparation.claim,
            label: "handback",
            write: () => preparation.yieldClaim(),
            falseMeansReclaimed: false,
            abortSignal: lifecycle.abortSignal,
            isStopped: () => lifecycle.abortSignal.aborted,
            formatError: formatErrorMessage,
            log: (message) => diagnosticLogger.warn(message),
          }),
      },
      onAdopted: lifecycle.onAdopted,
      onDeferred: lifecycle.onDeferred,
      onDeferredHeartbeat: lifecycle.onDeferredHeartbeat,
      deferredHeartbeatIntervalMs: lifecycle.deferredHeartbeatIntervalMs,
      onAbandoned: lifecycle.onAbandoned,
      onDropped: lifecycle.onDropped,
      ...(lifecycle.onFailed
        ? { onBackpressure: () => lifecycle.onFailed?.(new IngressQueueBackpressureError()) }
        : {}),
      abortSignal: lifecycle.abortSignal,
    },
  };
}
