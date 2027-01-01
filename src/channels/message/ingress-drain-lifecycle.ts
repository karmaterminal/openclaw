import type {
  FollowupQueueDisposition,
  TurnAdoptionLifecycle,
} from "../../auto-reply/get-reply-options.types.js";
import { IngressQueueBackpressureError } from "./ingress-queue-cap-drop.js";
import type { ChannelIngressQueueRecord } from "./ingress-queue.types.js";

export type ChannelIngressDispatchLifecycle = {
  abortSignal: AbortSignal;
  queuedPreparation?: TurnAdoptionLifecycle["queuedPreparation"];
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
    "onAdoptionFinalizing" | "onFailed" | "onCancelled" | "readLaneBacklog"
  > &
    Pick<TurnAdoptionLifecycle, "onBackpressure"> & {
      admission: "exclusive";
    };
} {
  return {
    turnAdoptionLifecycle: {
      admission: "exclusive",
      queuedPreparation: lifecycle.queuedPreparation,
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
