// Frond (karmaterminal, #1579): through the real runner, a posted room reply reaches every room
// message queued behind it, so the queued room turns stop answering the same question again.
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

export function registerRoomCompletedReplyCases({
  state,
  createMinimalRun,
  requireScheduledFollowupRunner,
}: RoomCompletedReplyFixture) {
  it("hands a posted room reply to every room message queued behind it (#1579)", async () => {
    const started = createDeferred();
    const release = createDeferred();
    const requests: Array<{ prompt: string; context: string }> = [];
    const sent: string[] = [];
    state.runEmbeddedAgentMock.mockImplementation(async (params) => {
      const index = requests.length;
      const context: string = params.currentInboundContext?.text ?? "";
      requests.push({ prompt: params.prompt, context });
      if (index === 0) {
        started.resolve();
        await release.promise;
      }
      // The scripted model answers the room's question unless its turn says it already did.
      if (context.includes(POSTED)) {
        return { payloads: [], meta: { durationMs: 0 } } satisfies EmbeddedAgentRunResult;
      }
      const text = `ROOM_ANSWER_${index}`;
      sent.push(text);
      return {
        payloads: [],
        meta: { durationMs: 0 },
        sourceReplyDeliveryState: "delivered",
        didDeliverSourceReplyViaMessageTool: true,
        messagingToolSentTargets: [
          {
            tool: "message",
            provider: "discord",
            to: "channel:24680",
            text,
            sourceReplyFinal: true,
          },
        ],
      } satisfies EmbeddedAgentRunResult;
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
    // Three peers answer on the same topic while the turn runs, each quoting a different message.
    const queued = ["cael", "ronan", "rune"].map((sender, index) => {
      const run = createMinimalRun({
        ...shared,
        sessionCtx: { ...shared.sessionCtx, MessageSid: `room-${index}`, SenderId: sender },
        isActive: true,
        bindActiveAuthority: false,
        isRunActive: () => true,
        shouldFollowup: true,
        resolvedQueueMode: "followup",
      });
      run.followupRun.prompt = `${sender} on the same topic`;
      run.followupRun.originatingReplyToId = `quoted-${index}`;
      run.followupRun.currentInboundContext = { text: `Room history for ${sender}` };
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

      // One answer for the room, one turn per queued message.
      expect(sent).toEqual(["ROOM_ANSWER_0"]);
      expect(requests.map(({ prompt }) => prompt)).toEqual([
        "hello",
        "cael on the same topic",
        "ronan on the same topic",
        "rune on the same topic",
      ]);
      expect(requests[0]!.context).not.toContain(POSTED);
      for (const [index, request] of requests.slice(1).entries()) {
        expect(request.context).toContain(`Room history for ${["cael", "ronan", "rune"][index]}`);
        expect(request.context.split(POSTED)).toHaveLength(2);
        expect(request.context).not.toContain("preceding turn already delivered");
      }
    } finally {
      release.resolve();
      await first;
    }
  });
}
