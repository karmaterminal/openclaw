// The `[continuation:delegate-spawn-interrupted]` notice (RFC
// docs/design/continue-work-signal-v2.md §5.4.4, Q3). A claimed delegate whose
// admission cannot be proven is never spawned again; its owning session gets
// exactly one durable notice instead. The idempotency key is derived from the
// custody record or queue entry that owed the notice, so every writer (the
// Doctor import, recovery, the post-compaction drain) collapses onto one
// session-delivery row for the same source.
import {
  SessionRecipientAuthoritySchema,
  type SessionRecipientAuthority,
} from "../../../config/sessions/session-recipient-authority-types.js";
import type { QueuedSessionDeliveryPayload } from "../../../infra/session-delivery-queue-storage.js";
import { formatDelegateTaskForSystemEvent } from "../delegate-system-event.js";
import type { RequesterOccurrence } from "../requester-occurrence.types.js";

/** @internal Tests find the notice by this tag; production emits it in this module. */
export const CONTINUATION_SPAWN_INTERRUPTED_NOTICE_TAG =
  "[continuation:delegate-spawn-interrupted]";

/** @internal Tests find the notice by this tag; production emits it in this module. */
export const CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG = "[continuation:delegate-refused]";

/** What owed the notice: a custody record, or a session-queue entry with no record. */
export type ContinuationSpawnInterruptedSource =
  | { kind: "record"; recordId: string; childRunIds: readonly string[] }
  | { kind: "queue-entry"; entryId: string };

function sourceIdempotencyKey(source: ContinuationSpawnInterruptedSource): string {
  return source.kind === "record"
    ? `continuation-spawn-interrupted:record:${source.recordId}`
    : `continuation-spawn-interrupted:queue-entry:${source.entryId}`;
}

function describeSource(source: ContinuationSpawnInterruptedSource): string {
  if (source.kind === "queue-entry") {
    return `Queued post-compaction delegate ${source.entryId} was enqueued before this build and records no spawn attempt.`;
  }
  const attempts =
    source.childRunIds.length > 0
      ? `Recorded child run IDs: ${source.childRunIds.join(", ")}.`
      : "It was claimed by an earlier build, which recorded no child run ID.";
  return `Delegate record ${source.recordId} was claimed for a spawn before a restart. ${attempts}`;
}

/**
 * What a session is told of a delegate refused for its requester's access: which one, and that
 * nobody does its work instead. It names no person, scope or cause, and not the work.
 */
function formatDelegateRefusedNotice(id: string, requestedAt?: number): string {
  const requested =
    requestedAt === undefined ? "" : `, requested at ${new Date(requestedAt).toISOString()},`;
  return [
    CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG,
    `Delegate ${id}${requested} did not start and will not start: the access it was requested under could not be confirmed when it was due.`,
    "Do not redo that work on your own; ask for it to be requested again if it is still needed.",
  ].join("\n");
}

/** Session-queue payload for the notice; the caller enqueues it in its own commit. */
export function buildContinuationSpawnInterruptedNotice(params: {
  sessionKey: string;
  source: ContinuationSpawnInterruptedSource;
  task: string;
  expectedRequesterOccurrence?: RequesterOccurrence;
  recipientAuthority?: SessionRecipientAuthority;
  /** It was refused before its spawn; see {@link formatDelegateRefusedNotice}. */
  refused?: boolean;
  /** When it was asked for, said of a refused one. */
  requestedAt?: number;
}): Extract<QueuedSessionDeliveryPayload, { kind: "systemEvent" }> {
  const parsed = SessionRecipientAuthoritySchema.safeParse(params.recipientAuthority);
  const authority = parsed.success ? parsed.data : undefined;
  const target = authority?.noticeTarget;
  return {
    kind: "systemEvent",
    sessionKey: params.sessionKey,
    text: params.refused
      ? formatDelegateRefusedNotice(
          params.source.kind === "record" ? params.source.recordId : params.source.entryId,
          params.requestedAt,
        )
      : [
          CONTINUATION_SPAWN_INTERRUPTED_NOTICE_TAG,
          describeSource(params.source),
          "Its admission could not be proven, so it was not started again.",
          `Task: ${formatDelegateTaskForSystemEvent(params.task)}`,
          "Issue a new continue_delegate if the work is still needed.",
        ].join("\n"),
    // A wake of its own would run the model on the refused request without the requester's access.
    ...(params.refused ? { returnWake: false as const } : {}),
    idempotencyKey: sourceIdempotencyKey(params.source),
    // The row must outlive the in-memory event until the prompt adopts it.
    awaitPromptAdoption: true,
    ...(target && authority.noticeOccurrence && target.sessionKey === params.sessionKey
      ? { agentId: target.agentId, recipientAuthority: authority }
      : params.expectedRequesterOccurrence?.ownerAbsent
        ? { expectedRequesterOccurrence: params.expectedRequesterOccurrence }
        : {}),
  };
}
