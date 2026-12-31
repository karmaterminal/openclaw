/**
 * Delegates recorded before a record said what it was accepted under. Nothing in such a record
 * tells an ordinary delegate from one accepted on a person's authority, so it is neither started
 * nor thrown away: it is held as a quarantine (custody-record-codec.ts) with its task, reason and
 * attached files, its session is told once, and only `/continuations reconcile` ends it.
 *
 * A held record is outside the live set, so it takes no chain or per-turn slot and no pending
 * count. Whatever fold cost it carries stays owed and is charged like any other.
 */
import { prepareSessionDeliveryEnqueue } from "../../infra/session-delivery-queue-storage.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { surfaceDurableContinuationNotice } from "./continuation-notice-surface.js";
import { loadContinuationCustodyPayload } from "./custody/custody-payload-store.js";
import {
  isHeldContinuationQuarantine,
  readHeldAttachmentId,
} from "./custody/custody-record-codec.js";
import { holdContinuationRecord } from "./custody/custody-store.js";
import type { ContinuationRecord } from "./custody/custody-store.types.js";
import { readDelegateDispatchBasis } from "./delegate-dispatch-grant.js";
import {
  decodeDelegateState,
  type DelegateCustodyRecord,
  listQueuedPendingFlows,
} from "./delegate-flow-store.js";
import { formatDelegateTaskForSystemEvent } from "./delegate-system-event.js";

const log = createSubsystemLogger("continuation/delegate-store");

const UNMARKED_DELEGATE_HELD_PHASE = "Delegate held: saved without what it was accepted under";
export const UNMARKED_DELEGATE_RECONCILED_PHASE =
  "Held delegate reconciled: cancelled without dispatch";
const UNMARKED_DELEGATE_HELD_REASON =
  "Saved by an earlier build that did not record whose authority it was accepted under, so it was not started.";

/** @internal Tests find the notice by this tag; production emits it in this module. */
export const UNMARKED_DELEGATE_HELD_TAG = "[continuation:delegate-held]";

/** Whether this record was ever one of these holds, reconciled or not. */
export function isUnmarkedDelegateHold(record: ContinuationRecord): boolean {
  return (
    (record.phase === UNMARKED_DELEGATE_HELD_PHASE && isHeldContinuationQuarantine(record)) ||
    record.phase === UNMARKED_DELEGATE_RECONCILED_PHASE
  );
}

/** A decodable record that names no basis; malformed state belongs to the recovery classifier. */
export function isUnmarkedDelegateRecord(record: DelegateCustodyRecord): boolean {
  const state = decodeDelegateState(record);
  return state !== undefined && readDelegateDispatchBasis(state.dispatchGrant) === "unmarked";
}

export async function listUnmarkedQueuedDelegates(
  sessionKey: string,
): Promise<DelegateCustodyRecord[]> {
  return (await listQueuedPendingFlows(sessionKey)).filter(isUnmarkedDelegateRecord);
}

/** What became of a held delegate's files; undefined when it had none. */
export function describeHeldDelegateFiles(files: {
  kept: number;
  unreadable?: boolean;
}): string | undefined {
  if (files.unreadable) {
    return "Its attached files could not be read when it was held, so a new request has to attach them again.";
  }
  if (files.kept === 0) {
    return undefined;
  }
  return files.kept === 1
    ? "Its attached file is kept with it, but a new request has to attach it again."
    : `Its ${files.kept} attached files are kept with it, but a new request has to attach them again.`;
}

/** What `/continuations` says of the files of a record that is held now. */
export async function describeHeldRecordFiles(record: ContinuationRecord): Promise<string> {
  if (!decodeDelegateState(record)?.attachmentCount) {
    return "";
  }
  const kept = (await loadHeldFiles(record, readHeldAttachmentId(record)))?.attachments.length;
  return kept
    ? ` · ${kept} attached file${kept === 1 ? "" : "s"} kept`
    : " · attached files missing or unreadable";
}

async function loadHeldFiles(record: ContinuationRecord, attachmentId: string | undefined) {
  return attachmentId
    ? await loadContinuationCustodyPayload(attachmentId, {
        recordId: record.recordId,
        ownerKey: record.ownerSessionKey,
      })
    : undefined;
}

/** The one notice for a delegate that is held, or a queue entry whose record cannot vouch for it. */
export function buildUnmarkedDelegateHeldNotice(params: {
  source: { kind: "record" | "queue-entry"; id: string };
  ownerSessionKey: string;
  task: string;
  sessionKey: string;
  agentId?: string;
  files: Parameters<typeof describeHeldDelegateFiles>[0];
}) {
  const { source, sessionKey, agentId } = params;
  const files = describeHeldDelegateFiles(params.files);
  return {
    kind: "systemEvent" as const,
    sessionKey,
    ...(agentId ? { agentId } : {}),
    text: [
      UNMARKED_DELEGATE_HELD_TAG,
      `A continue_delegate of ${params.ownerSessionKey} was not started. ${UNMARKED_DELEGATE_HELD_REASON}`,
      `Task: ${formatDelegateTaskForSystemEvent(params.task)}`,
      ...(files ? [files] : []),
      source.kind === "record"
        ? `It is held as ${source.id}. If it is still needed, ask for it again; the new request replaces it. End the hold with /continuations reconcile ${source.id}, which cancels it without dispatch and deletes any files kept with it.`
        : `It is held in the delivery queue as ${source.id}. If it is still needed, ask for it again.`,
    ].join("\n"),
    idempotencyKey: `continuation-delegate-held:${source.kind}:${source.id}`,
    awaitPromptAdoption: true,
    // Its own turn would run the model on the held request; the next turn reads it instead.
    returnWake: false as const,
  };
}

/**
 * Hold one record. The notice commits with the hold, so a restart finds either the untouched
 * record or the held one with its notice. False when the record moved on meanwhile.
 */
export async function holdUnmarkedDelegate(
  record: DelegateCustodyRecord,
  options: { ownerAgentId?: string; noticeSessionKey?: string } = {},
): Promise<boolean> {
  const state = decodeDelegateState(record);
  if (!state) {
    return false;
  }
  const sessionKey = options.noticeSessionKey ?? record.ownerSessionKey;
  const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? options.ownerAgentId;
  const { attachmentId } = record;
  const files = await loadHeldFiles(record, attachmentId);
  const attachmentCount = files?.attachments.length ?? state.attachmentCount;
  const notice = buildUnmarkedDelegateHeldNotice({
    source: { kind: "record", id: record.recordId },
    ownerSessionKey: record.ownerSessionKey,
    task: state.task,
    sessionKey,
    ...(agentId ? { agentId } : {}),
    files: {
      kept: files?.attachments.length ?? 0,
      unreadable: !files && (attachmentId !== undefined || attachmentCount !== undefined),
    },
  });
  const now = Date.now();
  const { bound } = prepareSessionDeliveryEnqueue(notice, now);
  const { attachmentId: _named, ...kept } = state;
  const held = await holdContinuationRecord({
    recordId: record.recordId,
    ownerSessionKey: record.ownerSessionKey,
    expectedRevision: record.revision,
    phase: UNMARKED_DELEGATE_HELD_PHASE,
    failureReason: UNMARKED_DELEGATE_HELD_REASON,
    stateJson: JSON.stringify({
      ...kept,
      // Named even when it could not be read just now: a failed read must not delete the file.
      ...(attachmentId && attachmentCount ? { attachmentId, attachmentCount } : {}),
      // Whoever was told may list and end the hold.
      ...(agentId
        ? { spawnRequesterSessionKey: resolveSystemEventQueueKey(sessionKey, agentId) }
        : {}),
    }),
    receipt: bound,
    now,
  });
  if (held.outcome !== "held") {
    return false;
  }
  log.warn(
    `${UNMARKED_DELEGATE_HELD_TAG} flowId=${record.recordId} kind=${record.kind} session=${record.ownerSessionKey} notice=${sessionKey} deliveryId=${held.entryId}`,
  );
  await surfaceDurableContinuationNotice({
    entryId: held.entryId,
    entryStatus: held.entryStatus,
    sessionKey,
    ...(agentId ? { ownerAgentId: agentId } : {}),
    text: notice.text,
    reason: "continuation-delegate-held",
    wake: false,
  });
  return true;
}
