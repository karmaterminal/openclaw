import { emitContinuationDisabledSpan } from "../../infra/continuation-tracer.js";
import { enqueueSystemEvent } from "../../infra/system-events.js";
import { defaultRuntime } from "../../runtime.js";
import type { ContinuationSignalExtraction } from "../continuation/signal.js";
import { withContinuationOwner } from "../continuation/system-event-ownership.js";
import type { ContinuationWorkCap } from "../continuation/types.js";

const CONTINUE_WORK_CAP_LABELS: Record<ContinuationWorkCap, string> = {
  chain: "chain cap",
  cost: "cost cap",
  pending: "pending-work cap",
};

/**
 * The model-facing notice for continue_work elections a cap refused at scheduling, naming
 * each cap, or undefined when no cap refused one. Elections left unscheduled for another
 * reason (a replacement refusal) are not cap refusals and are not counted (#1582).
 */
export function formatContinueWorkCapNotice(
  capRefusals: ReadonlyArray<readonly [ContinuationWorkCap, number]>,
  requestCount: number,
): string | undefined {
  const counts = new Map<ContinuationWorkCap, number>();
  for (const [cap, count] of capRefusals) {
    if (count > 0) {
      counts.set(cap, (counts.get(cap) ?? 0) + count);
    }
  }
  const refused = [...counts.values()].reduce((sum, count) => sum + count, 0);
  if (refused === 0) {
    return undefined;
  }
  const caps = [...counts]
    .map(([cap, count]) =>
      counts.size === 1
        ? CONTINUE_WORK_CAP_LABELS[cap]
        : `${CONTINUE_WORK_CAP_LABELS[cap]}: ${count}`,
    )
    .join(", ");
  return requestCount > 1
    ? `[continuation] ${refused} of ${requestCount} continue_work elections were not scheduled (${caps}).`
    : `[continuation] continue_work election was not scheduled (${caps}).`;
}

// Emits the shared bracket continuation cap-gate rejection diagnostics
// (log line + trusted system event + `continuation.disabled` span). Split out
// of agent-runner-continuation-signal.ts to keep it within the max-lines
// budget. Behavior/order is identical to the monolith's inline reject paths.
export function emitBracketContinuationRejected(params: {
  sessionKey: string;
  ownerAgentId: string | undefined;
  signal: NonNullable<ContinuationSignalExtraction["signal"]>;
  defaultDelayMs: number;
  chainId: string | undefined;
  chainStepRemaining: number;
  disabledReason: "cap.chain" | "cap.cost";
  logMessage: string;
  systemEventMessage: string;
}): void {
  const {
    sessionKey,
    ownerAgentId,
    signal,
    defaultDelayMs,
    chainId,
    chainStepRemaining,
    disabledReason,
    logMessage,
    systemEventMessage,
  } = params;
  defaultRuntime.log(logMessage);
  enqueueSystemEvent(
    systemEventMessage,
    withContinuationOwner({ sessionKey, trusted: true }, ownerAgentId),
  );
  const isDelegate = signal.kind === "delegate";
  const delegateMode = isDelegate
    ? signal.silentWake
      ? "silent-wake"
      : signal.silent
        ? "silent"
        : "normal"
    : undefined;
  const delegateDelivery: "immediate" | "timer" | undefined = isDelegate
    ? (signal.delayMs ?? defaultDelayMs) > 0
      ? "timer"
      : "immediate"
    : undefined;
  emitContinuationDisabledSpan({
    chainId,
    chainStepRemaining,
    disabledReason,
    signalKind: isDelegate ? "bracket-delegate" : "bracket-work",
    delegateDelivery,
    delegateMode,
    log: defaultRuntime.log,
  });
}
