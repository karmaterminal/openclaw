import { surfaceDurableContinuationNotice } from "../auto-reply/continuation/continuation-notice-surface.js";
import type { DelegateCustodyRecord } from "../auto-reply/continuation/delegate-flow-store.js";
import { formatDelegateTaskForSystemEvent } from "../auto-reply/continuation/delegate-system-event.js";
import { captureContinuationQueueContext } from "../auto-reply/continuation/queue-context.js";
import { withContinuationOwner } from "../auto-reply/continuation/system-event-ownership.js";
import { hasCrossSessionDelegateTargeting } from "../auto-reply/continuation/targeting-pure.js";
import { enqueueSessionDeliveryWithStatus } from "../infra/session-delivery-queue-storage.js";
import { enqueueSystemEventRaw as enqueueSystemEvent } from "../infra/system-events.js";
import { defaultRuntime } from "../runtime.js";

const BRACKET_ELECTION_QUARANTINED_TAG = "[continuation:bracket-election-quarantined]";

export async function rejectOwnedCrossSessionTargeting(params: {
  crossSessionTargeting: "disabled" | "enabled";
  dispatchingSessionKey: string;
  eventSessionKey: string;
  ownerAgentId?: string;
  source: "bracket" | "tool";
  targeting: {
    targetSessionKey?: string;
    targetSessionKeys?: readonly string[];
    fanoutMode?: "tree" | "all";
  };
  task: string;
}): Promise<boolean> {
  if (
    params.crossSessionTargeting !== "disabled" ||
    !hasCrossSessionDelegateTargeting(params.targeting, params.dispatchingSessionKey)
  ) {
    return false;
  }
  defaultRuntime.log(
    `[subagent-chain-hop] Cross-session targeting rejected by policy for ${params.source} delegate in session ${params.dispatchingSessionKey}`,
  );
  enqueueSystemEvent(
    "[continuation] Delegate rejected: cross-session targeting is disabled by policy. " +
      'Use the default return target, targetSessionKey set to this session, or fanoutMode="tree". ' +
      `Task: ${params.task}`,
    withContinuationOwner(
      { sessionKey: params.eventSessionKey, trusted: true },
      params.ownerAgentId,
    ),
  );
  return true;
}

export function reportOwnedDelegateAdmissionFailure(params: {
  childSessionKey: string;
  eventSessionKey: string;
  ownerAgentId?: string;
}): void {
  defaultRuntime.error?.(
    `[continuation:delegate-admission-failed] child=${params.childSessionKey}`,
  );
  enqueueSystemEvent(
    "[continuation] Delegate was not scheduled because durable continuation custody admission failed. Retry the delegation.",
    withContinuationOwner(
      { sessionKey: params.eventSessionKey, trusted: true },
      params.ownerAgentId,
    ),
  );
}

/** Log and durably tell the owner about a quarantined bracket election; replays find the same notice. */
export async function reportQuarantinedBracketElection(params: {
  quarantine: DelegateCustodyRecord;
  runId: string;
  task: string;
  ambiguousRecordIds: readonly string[];
  eventSessionKey: string;
  ownerAgentId?: string;
}): Promise<void> {
  const { quarantine, runId, task } = params;
  defaultRuntime.error?.(
    `${BRACKET_ELECTION_QUARANTINED_TAG} run=${runId} session=${quarantine.ownerSessionKey} bracketRecordId=${quarantine.recordId} ambiguousRecordIds=${params.ambiguousRecordIds.join(",")} task=${task.slice(0, 80)}`,
  );
  const text = [
    BRACKET_ELECTION_QUARANTINED_TAG,
    `Run ${runId} of ${quarantine.ownerSessionKey} ended with a continue_delegate bracket that was neither dispatched nor counted as elected. ${quarantine.failureReason ?? ""}`.trim(),
    `Task: ${formatDelegateTaskForSystemEvent(task)}`,
    "If no such record did this work and it is still needed, issue a new continue_delegate.",
  ].join("\n");
  const enqueued = await enqueueSessionDeliveryWithStatus(
    {
      kind: "systemEvent",
      sessionKey: params.eventSessionKey,
      text,
      idempotencyKey: `continuation-bracket-quarantined:record:${quarantine.recordId}`,
      awaitPromptAdoption: true,
    },
    captureContinuationQueueContext(),
  );
  await surfaceDurableContinuationNotice({
    entryId: enqueued.id,
    entryStatus: enqueued.status,
    sessionKey: params.eventSessionKey,
    ...(params.ownerAgentId ? { ownerAgentId: params.ownerAgentId } : {}),
    text,
    reason: "continuation-bracket-election-quarantined",
  });
}
