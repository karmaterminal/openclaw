import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { ChannelMessageUnknownSendReconciliationResult } from "../../channels/message/types.js";
import { resolveDeliveryQueueAttemptCount } from "../delivery-queue-sqlite.types.js";
import { hasActiveDeliveryOwner, type QueuedDelivery } from "./delivery-queue-types.js";

const DEFAULT_MAX_RETRIES = 5;
const PROVEN_UNSENT_MAX_AGE_MS = 3 * 60 * 60_000;
const TEXT_FINAL_FIELDS: Record<string, true> = {
  text: true,
  replyToId: true,
  replyToTag: true,
  replyToCurrent: true,
};

export function isOrdinaryFinalText(
  payloads: readonly ReplyPayload[],
  isTextOnlyChannelData?: (channelData: NonNullable<ReplyPayload["channelData"]>) => boolean,
): boolean {
  const payload = payloads[0];
  return (
    payloads.length === 1 &&
    payload !== undefined &&
    Boolean(payload.text?.trim()) &&
    Object.entries(payload).every(
      ([field, value]) =>
        value === undefined ||
        Object.hasOwn(TEXT_FINAL_FIELDS, field) ||
        (field === "channelData" &&
          payload.channelData !== undefined &&
          isTextOnlyChannelData?.(payload.channelData) === true),
    )
  );
}

type UnknownSendRecovery =
  | Extract<ChannelMessageUnknownSendReconciliationResult, { status: "sent" }>
  | { status: "replay" }
  | { status: "defer-lookup"; reason: string }
  | { status: "unresolved"; reason: string };

export function resolveUnknownSendRecovery(
  entry: QueuedDelivery,
  reconciliation: ChannelMessageUnknownSendReconciliationResult | null,
): UnknownSendRecovery {
  if (reconciliation?.status === "sent") {
    return reconciliation;
  }
  if (
    reconciliation?.status === "not_sent" &&
    (entry.recoveryState === "send_attempt_started" ||
      (entry.ambiguousTransportError === true && !entry.confirmedPayloadIds))
  ) {
    return { status: "replay" };
  }
  const reason =
    reconciliation?.status === "unresolved" && reconciliation.error
      ? `uncertain platform send: reconciliation unresolved: ${reconciliation.error}`
      : "uncertain platform send: no conclusive channel receipt";
  if (
    reconciliation?.status === "unresolved" &&
    reconciliation.retryable === true &&
    resolveDeliveryQueueAttemptCount(entry) < resolveMaxRetries(entry)
  ) {
    return { status: "defer-lookup", reason };
  }
  return { status: "unresolved", reason };
}

export function shouldInspectQueuedDelivery(entry: QueuedDelivery, now: number): boolean {
  return Boolean(entry.settlement) || !hasActiveDeliveryOwner(entry, now);
}

export function recoveryPlatformAttemptId(entry: QueuedDelivery, claimedAttemptId?: string) {
  return claimedAttemptId !== undefined
    ? claimedAttemptId
    : typeof entry.platformSendAttemptId === "string"
      ? entry.platformSendAttemptId
      : entry.recoveryState === "producer_claimed" && typeof entry.producerClaimId === "string"
        ? entry.producerClaimId
        : typeof entry.completionRetention === "object" || entry.requiresProducerClaim === true
          ? null
          : undefined;
}

const PERMANENT_ERROR_PATTERNS: readonly RegExp[] = [
  /no conversation reference found/i,
  /chat not found/i,
  /user not found/i,
  /bot.*not.*member/i,
  /bot was blocked by the user/i,
  /forbidden: bot was kicked/i,
  /chat_id is empty/i,
  /recipient is not a valid/i,
  /ambiguous .* recipient/i,
  /User .* not in room/i,
];

export function resolveMaxRetries(entry: QueuedDelivery): number {
  const configured = entry.maxRetries;
  return typeof configured === "number" && Number.isInteger(configured) && configured > 0
    ? configured
    : DEFAULT_MAX_RETRIES;
}

export function resolveRecoveryMaxRetries(entry: QueuedDelivery, now: number): number {
  const maxRetries = resolveMaxRetries(entry);
  return entry.maxRetries === undefined &&
    entry.onlyUnsentFailures === true &&
    (entry.recoveryState === undefined || entry.recoveryState === "producer_claimed") &&
    now - entry.enqueuedAt < PROVEN_UNSENT_MAX_AGE_MS
    ? Math.max(maxRetries, resolveDeliveryQueueAttemptCount(entry) + 1)
    : maxRetries;
}

export function describeRetryExhaustion(entry: QueuedDelivery, now: number): string {
  const attempts = `${resolveDeliveryQueueAttemptCount(entry)}/${resolveMaxRetries(entry)}`;
  return entry.onlyUnsentFailures === true && entry.maxRetries === undefined
    ? `expired unsent after ${Math.floor((now - entry.enqueuedAt) / 60_000)}m (${attempts} attempts)`
    : `exceeded max retries (${attempts})`;
}

export function isPermanentDeliveryError(error: string): boolean {
  return PERMANENT_ERROR_PATTERNS.some((re) => re.test(error));
}
