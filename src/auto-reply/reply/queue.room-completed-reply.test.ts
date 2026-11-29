// Frond (karmaterminal, #1579): room messages queued behind a turn that posted its reply hear
// that it was posted, so a burst of queued room turns answers the room's question once.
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
const POSTED = "already posted a reply in this room";

const countPosted = (context: string | undefined) => (context ?? "").split(POSTED).length - 1;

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

// One busy thread: [id, quoted message, sender]. Each line quotes a different earlier message, or
// none. Ids are per case, because queue admission drops a message id it has already seen.
const BURST = [
  ["b1", "q", "cael"],
  ["b2", "b1", "ronan"],
  ["b3", undefined, "rune"],
  ["b4", "q", "figs"],
  ["b5", "b3", "silas"],
] as const;
const createBurst = (tag: string) =>
  BURST.map(([id, quoted, senderId]) =>
    roomRun(`${tag}:${id}`, { originatingReplyToId: quoted && `${tag}:${quoted}` }, { senderId }),
  );

/**
 * The burst queues while the room session's turn runs. A scripted model answers the room's open
 * question unless its turn says it already posted one; a turn that posts reports its delivery the
 * way the runner does after a successful message-tool reply.
 */
async function drainBurst(activeTurnPosted: boolean) {
  const tag = activeTurnPosted ? "active" : "queued";
  const queued = createBurst(tag);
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
    if (activeTurnPosted) {
      handoffCompletedSourceReply(operation, roomRun("q", {}, { senderId: "emeric" }));
    }
    scheduleFollowupDrain(ROOM_KEY, async (run) => {
      const context = run.currentInboundContext?.text;
      turns.push({ id: run.messageId, context });
      if (countPosted(context) > 0) {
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
        handoffCompletedSourceReply(turn, run);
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
  return { turns, posts, tag };
}

it.each([
  ["the active turn posted its reply", true, []],
  ["the first queued room turn posts the reply", false, ["b1"]],
] as const)(
  "a burst of queued room messages answers once when %s",
  async (_label, activeTurnPosted, expectedPosts) => {
    const { turns, posts, tag } = await drainBurst(activeTurnPosted);
    // Still one turn per message; later turns now know the reply was posted.
    expect(turns.map((turn) => turn.id)).toEqual(BURST.map(([id]) => `${tag}:${id}`));
    expect(posts).toEqual(expectedPosts.map((id) => `${tag}:${id}`));
    for (const turn of turns.slice(expectedPosts.length)) {
      expect(turn.context).toContain(`Recent chat history for ${turn.id}`);
      expect(countPosted(turn.context)).toBe(1);
    }
  },
);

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
    handoffCompletedSourceReply(operation, roomRun("q"));
    // A second posted reply before the drain does not repeat the fact.
    handoffCompletedSourceReply(operation, roomRun("q2"));
    scheduleFollowupDrain(ROOM_KEY, async (run) => {
      contexts.set(run.messageId, run.currentInboundContext?.text);
    });
    operation.complete();
    await other.controllerInput!.settlement.promise;
    await same.controllerInput!.settlement.promise;
    expect(contexts.get(`${label}:o1`)).toBe(`Recent chat history for ${label}:o1`);
    expect(countPosted(contexts.get(`${label}:s1`))).toBe(1);
  } finally {
    operation.complete();
    clearFollowupQueue(ROOM_KEY);
  }
});
