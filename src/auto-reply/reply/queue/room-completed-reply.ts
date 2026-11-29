// Frond (karmaterminal, #1579): a room message queued behind a turn hears that the turn posted.
import { appendCurrentInboundContext } from "../../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import { normalizeChatType } from "../../../channels/chat-type.js";
import { channelRouteDedupeKey } from "../../../plugin-sdk/channel-route.js";
import type {
  ReplyOperation,
  SessionControllerMailbox,
} from "../../../sessions/session-controller.contracts.js";
import { isSessionControllerSourceQueued } from "../../../sessions/session-controller.mailbox-source.js";
import type { FollowupRun } from "./types.js";

const ROOM_COMPLETED_REPLY_INSTRUCTION =
  "While this room message waited in the queue, you already posted a reply in this room with the message tool. The room history shown with this message was read when it arrived and never includes your own messages, so that reply is not in it. Do not post the same answer again; reply only if this message needs something your reply did not already cover.";

/** The room a reply lands in: route, conversation and chat type, without the reply anchor. */
function resolveRoomKey(run: FollowupRun): string {
  return JSON.stringify([
    channelRouteDedupeKey({
      channel: run.originatingChannel,
      to: run.originatingTo,
      accountId: run.originatingAccountId,
      threadId: run.originatingThreadId,
    }),
    run.originatingChatId ?? "",
    normalizeChatType(run.originatingChatType) ?? "",
  ]);
}

/**
 * A queued room message runs on the room history its channel read when it arrived, which never
 * shows this agent's own messages, so nothing in its turn says a reply was posted while it waited.
 * After a turn posts its reply, every room message still queued in the same room and session hears
 * so once. Unlike the next-input handoff, the reply anchor does not scope it: lines in one busy
 * thread quote different messages. It changes no batching, authority, or delivery.
 */
export function handoffCompletedRoomReply(
  operation: ReplyOperation,
  source: FollowupRun,
  mailbox: SessionControllerMailbox | undefined,
): void {
  if (!mailbox || operation.result || operation.abortSignal.aborted) {
    return;
  }
  const room = resolveRoomKey(source);
  for (const input of mailbox.entries) {
    const next = input.source;
    if (
      !next ||
      input.claim ||
      !isSessionControllerSourceQueued(input) ||
      input.retirementRequested ||
      input.abortSignal.aborted ||
      next.currentInboundEventKind !== "room_event" ||
      (next.admissionSessionId ?? next.run.sessionId) !== operation.sessionId ||
      next.run.sourceReplyDeliveryMode !== "message_tool_only" ||
      resolveRoomKey(next) !== room ||
      next.currentInboundContext?.fragments?.some(
        (fragment) => fragment.text === ROOM_COMPLETED_REPLY_INSTRUCTION,
      )
    ) {
      continue;
    }
    next.currentInboundContext = appendCurrentInboundContext(next.currentInboundContext, [
      { kind: "runtime-instruction", text: ROOM_COMPLETED_REPLY_INSTRUCTION },
    ]);
  }
}
