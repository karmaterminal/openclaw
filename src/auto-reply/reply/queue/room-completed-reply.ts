import { resolveExplicitFinalSourceReplyDeliveryEvidence } from "../../../agents/embedded-agent-runner/delivery-evidence.js";
import { appendCurrentInboundContext } from "../../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
// Frond (karmaterminal, #1579): a room message queued behind a turn hears that the turn posted a
// message-tool reply.
import type { CurrentInboundPromptContext } from "../../../agents/internal-runtime-context.js";
import { normalizeChatType } from "../../../channels/chat-type.js";
import { channelRouteDedupeKey } from "../../../plugin-sdk/channel-route.js";
import type {
  ReplyOperation,
  SessionControllerMailbox,
} from "../../../sessions/session-controller.contracts.js";
import { isSessionControllerSourceQueued } from "../../../sessions/session-controller.mailbox-source.js";
import type { FollowupRun } from "./types.js";

/** The posting turn's completion evidence; only a final message-tool reply counts. */
export type RoomReplyDeliveryEvidence = Parameters<
  typeof resolveExplicitFinalSourceReplyDeliveryEvidence
>[0];

const ROOM_COMPLETED_REPLY_INSTRUCTION =
  "While this room message waited in the queue, you already posted a reply in this room to the earlier messages, using the message tool. The room history shown with this message was read when it arrived and never includes your own messages, so that reply is missing from it. Do not repeat that reply on your own; answer what is new in this message as you normally would, including explicit requests to repeat or discuss the prior reply.";
const ROOM_COMPLETED_REPLY_FRAGMENT = {
  kind: "runtime-instruction",
  text: ROOM_COMPLETED_REPLY_INSTRUCTION,
} as const;

/** Removes the note appendCurrentInboundContext added, with its joiner, from rendered text. */
function withoutNoteText(text: string | undefined): string | undefined {
  return text === undefined
    ? undefined
    : text
        .replace(`${ROOM_COMPLETED_REPLY_INSTRUCTION}\n\n`, "")
        .replace(`\n\n${ROOM_COMPLETED_REPLY_INSTRUCTION}`, "")
        .replace(ROOM_COMPLETED_REPLY_INSTRUCTION, "") || undefined;
}

function withoutNote(
  context: CurrentInboundPromptContext | undefined,
): CurrentInboundPromptContext | undefined {
  if (!context?.fragments?.some((fragment) => fragment.text === ROOM_COMPLETED_REPLY_INSTRUCTION)) {
    return context;
  }
  const text = withoutNoteText(context.text);
  if (text === undefined) {
    return undefined;
  }
  const resumableText = withoutNoteText(context.resumableText);
  return {
    ...context,
    text,
    ...(resumableText !== undefined ? { resumableText } : {}),
    fragments: context.fragments.filter(
      (fragment) => fragment.text !== ROOM_COMPLETED_REPLY_INSTRUCTION,
    ),
  };
}

/**
 * A collected turn renders every member's context, so the note each queued room message carries
 * would repeat once per member. Collects the members without it and adds it once to the turn.
 * Everything else collect merges is unchanged.
 */
export function collectWithRoomReplyNoteOnce(
  items: ReadonlyArray<Pick<FollowupRun, "currentInboundContext">>,
  collect: (
    items: ReadonlyArray<Pick<FollowupRun, "currentInboundContext">>,
  ) => CurrentInboundPromptContext | undefined,
): CurrentInboundPromptContext | undefined {
  const members = items.map((item) => ({
    currentInboundContext: withoutNote(item.currentInboundContext),
  }));
  if (
    members.every(
      (member, index) => member.currentInboundContext === items[index]?.currentInboundContext,
    )
  ) {
    return collect(items);
  }
  return appendCurrentInboundContext(collect(members), [ROOM_COMPLETED_REPLY_FRAGMENT]);
}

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
 * After a turn posts a final message-tool reply, every room message still queued in the same room
 * and session hears so once. A completed source reply can also be a current-channel show_widget
 * receipt, which is not the reply this note names, so only a final message-tool send counts. Like
 * the next-input handoff, the note keeps explicit requests to repeat or discuss that reply.
 * Unlike the next-input handoff, the reply anchor does not scope it: lines in one busy thread quote
 * different messages. It changes no batching, authority, or delivery.
 */
export function handoffCompletedRoomReply(
  operation: ReplyOperation,
  source: FollowupRun,
  mailbox: SessionControllerMailbox | undefined,
  delivery: RoomReplyDeliveryEvidence | undefined,
): void {
  if (
    !mailbox ||
    !delivery ||
    resolveExplicitFinalSourceReplyDeliveryEvidence(delivery) !== true ||
    operation.result ||
    operation.abortSignal.aborted
  ) {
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
      ROOM_COMPLETED_REPLY_FRAGMENT,
    ]);
  }
}
