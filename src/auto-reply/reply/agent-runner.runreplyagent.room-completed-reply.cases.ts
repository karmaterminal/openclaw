// Frond (karmaterminal, #1579): through the real runner, a posted message-tool room reply reaches
// every room message queued behind it, so the queued room turns stop answering the same question
// again, still answer anything new, and are not told a widget-only turn posted a reply.
import { expect, it, type Mock } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import type { TemplateContext } from "../templating.js";
import type { ReplyPayload } from "../types.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import type { FollowupRun } from "./queue.js";

type RoomCompletedReplyFixture = {
  state: { runEmbeddedAgentMock: Mock };
  createMinimalRun: (params?: {
    opts?: InternalGetReplyOptions;
    currentInboundEventKind?: FollowupRun["currentInboundEventKind"];
    sessionCtx?: Partial<TemplateContext>;
    runOverrides?: Partial<FollowupRun["run"]>;
    isActive?: boolean;
    bindActiveAuthority?: boolean;
    isRunActive?: () => boolean;
    shouldFollowup?: boolean;
    resolvedQueueMode?: string;
  }) => {
    followupRun: FollowupRun;
    run: () => Promise<ReplyPayload | ReplyPayload[] | undefined>;
  };
  requireScheduledFollowupRunner: () => (run: FollowupRun) => Promise<void>;
};

const POSTED = "already posted a reply in this room";
const ANSWER_NEW = "answer what is new in this message";
// The next-input handoff's exception, which the room note keeps.
const REPEAT_EXCEPTION = "including explicit requests to repeat or discuss the prior reply";
const REPEAT_REQUEST = "figs asks you to repeat your earlier reply";

/** A final message-tool reply to the room. */
function messageToolReply(text: string): EmbeddedAgentRunResult {
  return {
    payloads: [],
    meta: { durationMs: 0 },
    sourceReplyDeliveryState: "delivered",
    didDeliverSourceReplyViaMessageTool: true,
    messagingToolSentTargets: [
      { tool: "message", provider: "discord", to: "channel:24680", text, sourceReplyFinal: true },
    ],
  };
}

/** A turn whose only delivery was a current-channel show_widget receipt. */
const WIDGET_ONLY_REPLY: EmbeddedAgentRunResult = {
  payloads: [],
  meta: { durationMs: 0 },
  sourceReplyDeliveryState: "delivered",
  didDeliverSourceReplyViaMessageTool: true,
};

export function registerRoomCompletedReplyCases({
  state,
  createMinimalRun,
  requireScheduledFollowupRunner,
}: RoomCompletedReplyFixture) {
  /**
   * While a room turn runs, peers post on the same topic (each quoting a different message), one
   * asks something unrelated and one asks to repeat the posted reply. The scripted model follows
   * the note: it answers a new question always, a repeat request when the note allows it, and the
   * room's question only when its turn does not say a reply was already posted.
   */
  async function drainRoomBurst(firstTurn: "message" | "widget") {
    const started = createDeferred();
    const release = createDeferred();
    const requests: Array<{ prompt: string; context: string }> = [];
    const sent: string[] = [];
    state.runEmbeddedAgentMock.mockImplementation(async (params) => {
      const index = requests.length;
      const prompt: string = params.prompt;
      const context: string = params.currentInboundContext?.text ?? "";
      requests.push({ prompt, context });
      if (index === 0) {
        started.resolve();
        await release.promise;
        if (firstTurn === "widget") {
          return WIDGET_ONLY_REPLY;
        }
      }
      const allowed =
        prompt.startsWith("new question") ||
        (prompt === REPEAT_REQUEST && context.includes(REPEAT_EXCEPTION));
      if (!allowed && context.includes(POSTED)) {
        return { payloads: [], meta: { durationMs: 0 } } satisfies EmbeddedAgentRunResult;
      }
      const text = `ROOM_ANSWER_${index}`;
      sent.push(text);
      return messageToolReply(text);
    });
    const shared = {
      opts: { sourceReplyDeliveryMode: "message_tool_only" },
      currentInboundEventKind: "room_event",
      sessionCtx: {
        Provider: "discord",
        OriginatingChannel: "discord",
        OriginatingTo: "channel:24680",
        ChatType: "channel",
      },
      runOverrides: {
        messageProvider: "discord",
        chatType: "channel",
        sourceReplyDeliveryMode: "message_tool_only",
        config: {
          messages: {
            groupChat: { unmentionedInbound: "room_event", visibleReplies: "message_tool" },
          },
        },
      },
    } satisfies NonNullable<Parameters<typeof createMinimalRun>[0]>;
    const first = createMinimalRun(shared).run();
    await started.promise;
    const prompts = [
      "cael on the same topic",
      "new question from elliott",
      "ronan on the same topic",
      REPEAT_REQUEST,
      "rune on the same topic",
    ];
    const queued = prompts.map((prompt, index) => {
      const run = createMinimalRun({
        ...shared,
        sessionCtx: { ...shared.sessionCtx, MessageSid: `room-${firstTurn}-${index}` },
        isActive: true,
        bindActiveAuthority: false,
        isRunActive: () => true,
        shouldFollowup: true,
        resolvedQueueMode: "followup",
      });
      run.followupRun.prompt = prompt;
      run.followupRun.originatingReplyToId = `quoted-${index}`;
      run.followupRun.currentInboundContext = { text: `Room history for message ${index}` };
      return run;
    });
    try {
      for (const run of queued) {
        await expect(run.run()).resolves.toBeUndefined();
      }
      expect(requests).toHaveLength(1);
      release.resolve();
      await first;
      await requireScheduledFollowupRunner()(queued[0]!.followupRun);
      for (const run of queued) {
        await run.followupRun.controllerInput!.settlement.promise;
      }
    } finally {
      release.resolve();
      await first;
    }
    // Still one turn per message, in order.
    expect(requests.map(({ prompt }) => prompt)).toEqual(["hello", ...prompts]);
    for (const [index, request] of requests.slice(1).entries()) {
      expect(request.context).toContain(`Room history for message ${index}`);
      expect(request.context).not.toContain("preceding turn already delivered");
    }
    return { requests, sent };
  }

  it("hands a posted room reply to every room message queued behind it, which still answers a new question and a repeat request (#1579)", async () => {
    const { requests, sent } = await drainRoomBurst("message");
    expect(sent).toEqual(["ROOM_ANSWER_0", "ROOM_ANSWER_2", "ROOM_ANSWER_4"]);
    for (const request of requests.slice(1)) {
      expect(request.context.split(POSTED)).toHaveLength(2);
      expect(request.context).toContain(ANSWER_NEW);
      expect(request.context).toContain(REPEAT_EXCEPTION);
    }
  });

  it("does not tell queued room messages that a widget-only turn posted a reply (#1579)", async () => {
    const { requests, sent } = await drainRoomBurst("widget");
    // The first queued turn answers the room; the turns behind it hear about that reply.
    expect(sent).toEqual(["ROOM_ANSWER_1", "ROOM_ANSWER_2", "ROOM_ANSWER_4"]);
    expect(requests[1]!.context).not.toContain(POSTED);
    for (const request of requests.slice(2)) {
      expect(request.context.split(POSTED)).toHaveLength(2);
    }
  });
}
