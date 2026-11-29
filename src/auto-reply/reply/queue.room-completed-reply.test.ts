// Frond (karmaterminal, #1579): room messages queued behind a turn that posted a message-tool
// reply hear that it was posted, so a burst of queued room turns answers the room's question once
// and still answers anything new.
import { expect, it } from "vitest";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import type { FollowupRun, QueueSettings } from "./queue.js";
import { enqueueFollowupRun, scheduleFollowupDrain } from "./queue.js";
import { createQueueTestRun, installQueueRuntimeErrorSilencer } from "./queue.test-helpers.js";
import { handoffCompletedSourceReply } from "./queue/drain.js";
import { clearFollowupQueue } from "./queue/state.js";

installQueueRuntimeErrorSilencer();

const ROOM = "1466192485440164011";
const ROOM_KEY = `agent:main:discord:channel:${ROOM}`;
const SESSION_ID = "room-session";
// Room events queue as followups under every mode but a configured collect.
const FOLLOWUP: QueueSettings = { mode: "followup", debounceMs: 0, cap: 50 };
const COLLECT: QueueSettings = { mode: "collect", debounceMs: 0, cap: 50 };
// The note, pinned: it names the reply that was posted and keeps new questions answerable.
const NOTE =
  "While this room message waited in the queue, you already posted a reply in this room to the earlier messages, using the message tool. The room history shown with this message was read when it arrived and never includes your own messages, so that reply is missing from it. Do not repeat that reply; answer only what is new in this message, as you normally would.";
// The completion evidence of a final message-tool reply to the room, and of a turn whose only
// delivery was a current-channel show_widget receipt (also a completed source reply).
const MESSAGE_TOOL_REPLY = {
  sourceReplyDeliveryState: "delivered",
  didDeliverSourceReplyViaMessageTool: true,
  messagingToolSentTargets: [
    {
      tool: "message",
      provider: "discord",
      to: `channel:${ROOM}`,
      text: "answer",
      sourceReplyFinal: true,
    },
  ],
} as const;
const WIDGET_ONLY_REPLY = {
  sourceReplyDeliveryState: "delivered",
  didDeliverSourceReplyViaMessageTool: true,
  messagingToolSentTargets: [],
} as const;

const countNotes = (context: string | undefined) => (context ?? "").split(NOTE).length - 1;

function roomRun(
  id: string,
  overrides: Partial<Omit<FollowupRun, "run">> = {},
  execution: Partial<FollowupRun["run"]> = {},
): FollowupRun {
  return createQueueTestRun(
    {
      prompt: `room message ${id}`,
      messageId: id,
      currentInboundEventKind: "room_event",
      currentInboundContext: { text: `Recent chat history for ${id}` },
      originatingChannel: "discord",
      originatingTo: `channel:${ROOM}`,
      originatingChatId: ROOM,
      originatingChatType: "channel",
      ...overrides,
    },
    {
      sessionKey: ROOM_KEY,
      sessionId: SESSION_ID,
      messageProvider: "discord",
      sourceReplyDeliveryMode: "message_tool_only",
      ...execution,
    },
  );
}

// One busy thread: [id, quoted message, sender, asks something new]. Each line quotes a different
// earlier message, or none; n1 asks an unrelated question. Ids are per case, because queue
// admission drops a message id it has already seen.
const BURST = [
  ["b1", "q", "cael", false],
  ["b2", "b1", "ronan", false],
  ["n1", undefined, "elliott", true],
  ["b3", undefined, "rune", false],
  ["b4", "q", "figs", false],
  ["b5", "b3", "silas", false],
] as const;
const createBurst = (tag: string) =>
  BURST.map(([id, quoted, senderId, fresh]) =>
    roomRun(
      `${tag}:${id}`,
      {
        prompt: fresh ? `new question ${id}` : `room message ${id}`,
        originatingReplyToId: quoted && `${tag}:${quoted}`,
      },
      { senderId },
    ),
  );

/**
 * The burst queues while the room session's turn runs. The scripted model follows the note: it
 * answers a new question always, and the room's open question only when its turn does not say a
 * reply was already posted. A turn that posts reports a message-tool reply, as the runner does.
 */
async function drainBurst(activeTurn: "none" | "message" | "widget") {
  const queued = createBurst(activeTurn);
  const operation = createReplyOperation({
    sessionKey: ROOM_KEY,
    sessionId: SESSION_ID,
    resetTriggered: false,
  });
  const turns: Array<{ id?: string; context?: string }> = [];
  const posts: Array<string | undefined> = [];
  try {
    for (const run of queued) {
      expect(enqueueFollowupRun(ROOM_KEY, run, FOLLOWUP)).toBe(true);
    }
    if (activeTurn !== "none") {
      handoffCompletedSourceReply(
        operation,
        roomRun("q", {}, { senderId: "emeric" }),
        activeTurn === "message" ? MESSAGE_TOOL_REPLY : WIDGET_ONLY_REPLY,
      );
    }
    scheduleFollowupDrain(ROOM_KEY, async (run) => {
      const context = run.currentInboundContext?.text;
      turns.push({ id: run.messageId, context });
      if (!run.prompt.startsWith("new question") && countNotes(context) > 0) {
        return;
      }
      posts.push(run.messageId);
      const source = queued.find((candidate) => candidate.messageId === run.messageId);
      const turn = createReplyOperation({
        sessionKey: ROOM_KEY,
        sessionId: SESSION_ID,
        resetTriggered: false,
        mailboxClaim: source!.controllerInput!.claim!,
      });
      try {
        handoffCompletedSourceReply(turn, run, MESSAGE_TOOL_REPLY);
      } finally {
        turn.complete();
      }
    });
    operation.complete();
    for (const run of queued) {
      await run.controllerInput!.settlement.promise;
    }
  } finally {
    operation.complete();
    clearFollowupQueue(ROOM_KEY);
  }
  return { turns, posts };
}

it.each([
  ["the active turn posted a message-tool reply", "message", [], ["n1"]],
  ["the first queued room turn posts the reply", "none", ["b1"], ["b1", "n1"]],
  // A widget is not a message-tool reply, so the first queued turn still answers the room.
  ["the active turn delivered only a widget", "widget", ["b1"], ["b1", "n1"]],
] as const)(
  "a burst of queued room messages answers once, and the new question too, when %s",
  async (_label, activeTurn, unnoted, expectedPosts) => {
    const { turns, posts } = await drainBurst(activeTurn);
    const id = (name: string) => `${activeTurn}:${name}`;
    // Still one turn per message.
    expect(turns.map((turn) => turn.id)).toEqual(BURST.map(([name]) => id(name)));
    expect(posts).toEqual(expectedPosts.map(id));
    for (const turn of turns) {
      expect(turn.context).toContain(`Recent chat history for ${turn.id}`);
      const noted = !unnoted.some((name) => id(name) === turn.id);
      expect(countNotes(turn.context)).toBe(noted ? 1 : 0);
    }
  },
);

it("a collected burst carries the note once and still answers the new question", async () => {
  const operation = createReplyOperation({
    sessionKey: ROOM_KEY,
    sessionId: SESSION_ID,
    resetTriggered: false,
  });
  // Under a configured collect, one sender's lines in one room batch into a single turn.
  const queued = [
    roomRun("collect:c1", {}, { senderId: "cael" }),
    roomRun("collect:c2", {}, { senderId: "cael" }),
    roomRun("collect:n1", { prompt: "new question collect:n1" }, { senderId: "cael" }),
    roomRun("collect:c3", {}, { senderId: "cael" }),
  ];
  const turns: Array<{ prompt: string; context?: string }> = [];
  try {
    for (const run of queued) {
      expect(enqueueFollowupRun(ROOM_KEY, run, COLLECT)).toBe(true);
    }
    handoffCompletedSourceReply(
      operation,
      roomRun("q", {}, { senderId: "emeric" }),
      MESSAGE_TOOL_REPLY,
    );
    scheduleFollowupDrain(ROOM_KEY, async (run) => {
      turns.push({ prompt: run.prompt, context: run.currentInboundContext?.text });
    });
    operation.complete();
    for (const run of queued) {
      await run.controllerInput!.settlement.promise;
    }
  } finally {
    operation.complete();
    clearFollowupQueue(ROOM_KEY);
  }
  expect(turns).toHaveLength(1);
  // The new question is in the one turn, every member keeps its own context, and the note
  // that each member carried appears once.
  expect(turns[0]!.prompt).toContain("new question collect:n1");
  for (const run of queued) {
    expect(turns[0]!.context).toContain(`Recent chat history for ${run.messageId}`);
  }
  expect(countNotes(turns[0]!.context)).toBe(1);
});

it.each([
  ["another channel", { originatingTo: "channel:other", originatingChatId: "other" }],
  ["a thread of the room", { originatingThreadId: "thread" }],
  ["another account", { originatingAccountId: "other" }],
  [
    "an addressed request quoting another message",
    { currentInboundEventKind: "user_request", originatingReplyToId: "b1" },
  ],
] as const)("keeps a posted room reply out of %s", async (label, overrides) => {
  const operation = createReplyOperation({
    sessionKey: ROOM_KEY,
    sessionId: SESSION_ID,
    resetTriggered: false,
  });
  const other = roomRun(`${label}:o1`, overrides);
  const same = roomRun(`${label}:s1`);
  const contexts = new Map<string | undefined, string | undefined>();
  try {
    enqueueFollowupRun(ROOM_KEY, other, FOLLOWUP);
    enqueueFollowupRun(ROOM_KEY, same, FOLLOWUP);
    handoffCompletedSourceReply(operation, roomRun("q"), MESSAGE_TOOL_REPLY);
    // A second posted reply before the drain does not repeat the note.
    handoffCompletedSourceReply(operation, roomRun("q2"), MESSAGE_TOOL_REPLY);
    scheduleFollowupDrain(ROOM_KEY, async (run) => {
      contexts.set(run.messageId, run.currentInboundContext?.text);
    });
    operation.complete();
    await other.controllerInput!.settlement.promise;
    await same.controllerInput!.settlement.promise;
    expect(contexts.get(`${label}:o1`)).toBe(`Recent chat history for ${label}:o1`);
    expect(countNotes(contexts.get(`${label}:s1`))).toBe(1);
  } finally {
    operation.complete();
    clearFollowupQueue(ROOM_KEY);
  }
});
