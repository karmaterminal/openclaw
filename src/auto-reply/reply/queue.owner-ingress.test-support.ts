import { expect, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { InboundEventKind } from "../../channels/inbound-event/kind.js";
import {
  bindIngressLifecycleToReplyOptions,
  type ChannelIngressDispatchLifecycle,
} from "../../channels/message/ingress-drain-lifecycle.js";
import { createChannelIngressDrain } from "../../channels/message/ingress-drain.js";
import {
  createTestIngressQueue,
  withTempState,
} from "../../channels/message/ingress-drain.test-helpers.js";
import type { IngressRetryPolicyConfig } from "../../channels/message/ingress-retry-policy.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { createTestUserTurnTranscriptTarget } from "../../sessions/user-turn-transcript.test-support.js";
import {
  admitFollowupRunLifecycle,
  enqueueFollowupRun,
  scheduleFollowupDrain,
  type FollowupRun,
  type QueueSettings,
} from "./queue.js";
import { createQueueTestRun } from "./queue.test-helpers.js";
import { clearFollowupQueue, getExistingFollowupQueue } from "./queue/state.js";

const ROOM_LANE = "discord:channel:room";

export type Row = {
  id: string;
  kind?: InboundEventKind;
  from?: Partial<FollowupRun["run"]>;
  source?: () => Partial<Omit<FollowupRun, "run">>;
};
export type Harness = Awaited<ReturnType<typeof openRoomIngress>>;

export function textOf(row: Row): string {
  return `${row.kind === "user_request" ? "mention" : "room"} message ${row.id}`;
}

export function createRoomRun(
  key: string,
  row: Row,
  lifecycle: ChannelIngressDispatchLifecycle,
  transcripts = false,
): FollowupRun {
  const { turnAdoptionLifecycle } = bindIngressLifecycleToReplyOptions(lifecycle);
  return createQueueTestRun(
    {
      prompt: textOf(row),
      messageId: row.id,
      originatingChannel: "discord",
      originatingTo: "channel:room",
      originatingChatType: "channel",
      currentInboundEventKind: row.kind ?? "room_event",
      turnAdoptionLifecycle,
      abortSignal: turnAdoptionLifecycle.abortSignal,
      userTurnTranscriptRecorder: transcripts
        ? createUserTurnTranscriptRecorder({
            input: {
              text: textOf(row),
              senderIsOwner: row.from?.senderIsOwner,
              requesterOrigin: row.from?.requesterOrigin,
            },
            target: createTestUserTurnTranscriptTarget(),
            updateMode: "none",
          })
        : undefined,
      ...row.source?.(),
    },
    { sessionKey: key, senderId: "peer", messageProvider: "discord", ...row.from },
  );
}

export async function openRoomIngress(
  stateDir: string,
  rows: readonly Row[],
  options: {
    settings?: Partial<QueueSettings>;
    supersedes?: (candidateId: string, pendingId: string) => boolean;
    now?: () => number;
    claimLeaseMs?: number;
    retryPolicy?: IngressRetryPolicyConfig;
    transcripts?: boolean;
    enqueue?: (
      row: Row,
      lifecycle: ChannelIngressDispatchLifecycle,
    ) => FollowupRun | Promise<FollowupRun>;
  } = {},
) {
  const key = `agent:main:discord:channel:room:${expect.getState().currentTestName}`;
  const settings: QueueSettings = {
    mode: "collect",
    debounceMs: 0,
    cap: 50,
    dropPolicy: "old",
    ...options.settings,
  };
  const queue = createTestIngressQueue(stateDir, options.now ? { now: options.now } : {});
  const byId = new Map(rows.map((row) => [row.id, row]));
  const writes = { complete: new Map<string, number>(), fail: new Map<string, number>() };
  const record = (counts: Map<string, number>, ref: string | { id: string }) => {
    const id = typeof ref === "string" ? ref : ref.id;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  };
  const complete = queue.complete.bind(queue);
  queue.complete = async (...args: Parameters<typeof complete>) => {
    record(writes.complete, args[0]);
    return await complete(...args);
  };
  const fail = queue.fail.bind(queue);
  queue.fail = async (...args: Parameters<typeof fail>) => {
    record(writes.fail, args[0]);
    return await fail(...args);
  };
  const addRow = async (row: Row) => {
    byId.set(row.id, row);
    await queue.enqueue(row.id, { text: textOf(row) }, { laneKey: ROOM_LANE });
  };
  for (const row of rows) {
    await addRow(row);
  }
  const runs = new Map<string, FollowupRun>();
  let dispatched = createDeferred();
  const enqueueRoomRun = (row: Row, lifecycle: ChannelIngressDispatchLifecycle) => {
    const run = createRoomRun(key, row, lifecycle, options.transcripts);
    expect(enqueueFollowupRun(key, run, settings, "message-id", undefined, false)).toBe(true);
    return run;
  };
  const drain = createChannelIngressDrain({
    queue,
    deferredLaneOccupancy: "release",
    retryPolicy: options.retryPolicy ?? { baseMs: 1, maxMs: 1 },
    ...(options.now ? { now: options.now } : {}),
    ...(options.claimLeaseMs ? { claimLeaseMs: options.claimLeaseMs } : {}),
    ...(options.supersedes
      ? {
          shouldSupersedePending: (candidate: { id: string }, pending: { id: string }): boolean =>
            options.supersedes!(candidate.id, pending.id),
        }
      : {}),
    dispatchClaimedEvent: async (event, lifecycle) => {
      const row = byId.get(event.id) ?? { id: event.id };
      runs.set(row.id, await (options.enqueue ?? enqueueRoomRun)(row, lifecycle));
      dispatched.resolve();
      dispatched = createDeferred();
      return { kind: "deferred" as const };
    },
  });
  const dispatchRows = async (count = rows.length) => {
    for (let index = 0; index < count; index += 1) {
      const next = dispatched.promise;
      expect(await drain.drainOnce()).toEqual({ started: 1 });
      await next;
    }
  };
  const calls: FollowupRun[] = [];
  const adoptAndRecord = async (run: FollowupRun) => {
    calls.push(run);
    await admitFollowupRunLifecycle(run);
  };
  const endActiveTurn = async (execute = adoptAndRecord, onScheduled = () => {}) => {
    const settlements = (getExistingFollowupQueue(key)?.entries ?? []).map(
      (input) => input.settlement.promise,
    );
    scheduleFollowupDrain(key, execute);
    onScheduled();
    await Promise.allSettled(settlements);
    await vi.waitFor(() => expect(getExistingFollowupQueue(key)).toBeUndefined());
    await drain.waitForIdle();
  };
  return {
    key,
    settings,
    queue,
    drain,
    addRow,
    writes,
    runs,
    calls,
    dispatchRows,
    adoptAndRecord,
    endActiveTurn,
    dispose: () => {
      drain.dispose();
      clearFollowupQueue(key, "reset");
    },
  };
}

export async function withRoomIngress(
  rows: readonly Row[],
  run: (harness: Harness) => Promise<void>,
  options?: Parameters<typeof openRoomIngress>[2],
): Promise<void> {
  await withTempState(async (stateDir) => {
    const harness = await openRoomIngress(stateDir, rows, options);
    try {
      await run(harness);
    } finally {
      harness.dispose();
    }
  });
}

export async function expectSettledOnce(
  harness: Harness,
  completed: string[],
  failed: string[] = [],
) {
  expect(Object.fromEntries(harness.writes.complete)).toEqual(
    Object.fromEntries(completed.map((id) => [id, 1])),
  );
  expect(Object.fromEntries(harness.writes.fail)).toEqual(
    Object.fromEntries(failed.map((id) => [id, 1])),
  );
  expect(await harness.queue.listPending()).toEqual([]);
  expect(await harness.queue.listClaims()).toEqual([]);
}

export const ROOM_ORIGIN = {
  sessionKey: "agent:main:discord:channel:room",
  messageProvider: "discord",
  accountId: "default",
  chatType: "channel",
  conversationId: "channel:room",
  groupId: "room",
  groupChannel: "#room",
} as const;

export function sender(
  id: string,
  extra: Partial<FollowupRun["run"]> = {},
): Partial<FollowupRun["run"]> {
  return {
    senderId: id,
    senderName: id,
    senderUsername: `${id}-handle`,
    senderIsOwner: false,
    memberRoleIds: [`role-${id}`],
    requesterOrigin: {
      ...ROOM_ORIGIN,
      senderId: id,
      senderName: id,
      senderUsername: `${id}-handle`,
    },
    ...extra,
  };
}
