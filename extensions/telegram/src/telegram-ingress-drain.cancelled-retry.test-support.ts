// Frond (karmaterminal): the aged-row cancellation scenarios of telegram-ingress-drain.test.ts,
// moved here unchanged to keep that file under its line cap. A cancelled participant or queued
// turn spends no retry budget, so a row one try below the ceiling stays recoverable.
import { observeChannelIngressQueueWrite } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { DEFAULT_INGRESS_RETRY_MAX_ATTEMPTS } from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { expect, vi, type Mock } from "vitest";
import { createTelegramMessageProcessor } from "./bot-message.js";
import {
  createTelegramSpooledReplayDeferredParticipant,
  type TelegramSpooledReplayDeferredParticipant,
} from "./bot-processing-outcome.js";
import { createTelegramIngressMonitor } from "./telegram-ingress-drain.js";
import type { TelegramSpooledUpdatePayload } from "./telegram-ingress-spool.payload.js";
import { telegramSpooledUpdateLaneKey } from "./telegram-ingress-spool.test-support.js";

type Queue = Parameters<typeof createTelegramIngressMonitor>[0]["queue"];
type MockFn = ReturnType<typeof vi.fn>;
type DispatchMock = Mock<
  (
    params: Parameters<typeof import("./bot-message-dispatch.js").dispatchTelegramMessage>[0],
  ) => Promise<unknown>
>;

/** Received long before the dead-letter age floor, with one try left. */
async function enqueueAgedRowWithOneTryLeft(
  queue: Queue,
  eventId: string,
  payload: TelegramSpooledUpdatePayload,
): Promise<void> {
  const laneKey = telegramSpooledUpdateLaneKey(payload.update);
  await queue.enqueue(eventId, payload, { laneKey, receivedAt: 1 });
  for (let attempt = 1; attempt < DEFAULT_INGRESS_RETRY_MAX_ATTEMPTS; attempt += 1) {
    const claim = await queue.claim(eventId);
    if (!claim) {
      throw new Error("expected to claim the aged Telegram row");
    }
    await queue.release(claim, { lastError: "prior failure", releasedAt: 1 });
  }
}

async function expectRedeliveredWithPriorRetryFacts(queue: Queue, eventId: string) {
  expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);
  expect(await queue.listClaims()).toEqual([
    expect.objectContaining({
      id: eventId,
      attempts: DEFAULT_INGRESS_RETRY_MAX_ATTEMPTS - 1,
      lastError: "prior failure",
    }),
  ]);
}

async function expectCompletedAfter(queue: Queue, eventId: string, settle: () => void) {
  const completed = observeChannelIngressQueueWrite(queue, "complete", eventId);
  settle();
  await expect(completed).resolves.toBe(true);
  expect(await queue.listClaims()).toEqual([]);
  expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);
}

/** A coalesced member's aged row is released budget-free when its participant settles cancelled. */
export async function runCoalescedMemberCancelledScenario(params: {
  queue: Queue;
  cfg: OpenClawConfig;
  payload: TelegramSpooledUpdatePayload;
}): Promise<void> {
  const { queue, cfg, payload } = params;
  const eventId = String(payload.updateId).padStart(16, "0");
  await enqueueAgedRowWithOneTryLeft(queue, eventId, payload);
  // A non-head album member only defers its participant; the coalesced
  // turn settles it later with the shared result.
  const participants: TelegramSpooledReplayDeferredParticipant[] = [];
  const arrivals = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const monitor = createTelegramIngressMonitor({
    queue,
    getConfig: () => cfg,
    accountId: "default",
    dispatch: async () => {
      const participant = createTelegramSpooledReplayDeferredParticipant(
        `test:coalesced-member-${participants.length}`,
      );
      if (participant) {
        participants.push(participant);
        arrivals[participants.length - 1]?.resolve();
      }
    },
  });

  try {
    monitor.start();
    await arrivals[0]?.promise;
    participants[0]?.settle({ kind: "cancelled" });

    // Cancellation spends no budget, so the drain redelivers the row.
    await arrivals[1]?.promise;
    await expectRedeliveredWithPriorRetryFacts(queue, eventId);
    await expectCompletedAfter(queue, eventId, () =>
      participants[1]?.settle({ kind: "completed" }),
    );
  } finally {
    for (const participant of participants) {
      participant.settle({ kind: "skipped" });
    }
    await monitor.stop();
  }
}

/** A queued turn cleared before it ran keeps its aged row recoverable at the retry ceiling. */
export async function runQueuedTurnCancelledScenario(params: {
  queue: Queue;
  cfg: OpenClawConfig;
  buildTelegramMessageContext: MockFn;
  dispatchTelegramMessage: DispatchMock;
}): Promise<void> {
  const { queue, cfg, buildTelegramMessageContext, dispatchTelegramMessage } = params;
  const eventId = "7".padStart(16, "0");
  const update = {
    update_id: 7,
    message: {
      message_id: 456,
      text: "hello",
      from: { id: 111 },
      chat: { id: 111, type: "private" },
    },
  };
  await enqueueAgedRowWithOneTryLeft(queue, eventId, {
    version: 1,
    updateId: 7,
    receivedAt: 1,
    update,
  });

  buildTelegramMessageContext.mockResolvedValue({
    cfg: {},
    chatId: 111,
    ctxPayload: {
      From: "telegram:111",
      To: "telegram:111",
      ChatType: "direct",
      RawBody: "hello",
    },
    primaryCtx: { me: { username: "openclaw_bot" } },
    route: { sessionKey: "agent:main:main" },
    sendTyping: vi.fn().mockResolvedValue(undefined),
  });
  const finishRedelivery = Promise.withResolvers<void>();
  const redelivered = Promise.withResolvers<void>();
  dispatchTelegramMessage
    .mockImplementationOnce(async ({ turnAdoptionLifecycle }) => {
      turnAdoptionLifecycle?.onDeferred?.();
      // The reply lane settles a cleared queued turn through onCancelled and
      // falls back to abandonment only when the lifecycle cannot cancel.
      if (turnAdoptionLifecycle?.onCancelled) {
        void turnAdoptionLifecycle.onCancelled();
      } else {
        void turnAdoptionLifecycle?.onAbandoned?.();
      }
      return { kind: "completed" };
    })
    .mockImplementationOnce(async ({ turnAdoptionLifecycle }) => {
      redelivered.resolve();
      await finishRedelivery.promise;
      await turnAdoptionLifecycle?.onAdopted();
      return { kind: "completed" };
    });
  const processMessage = createTelegramMessageProcessor({
    bot: {},
    account: {},
    historyLimit: 0,
    dmPolicy: {},
    allowFrom: [],
    groupAllowFrom: [],
    ackReactionScope: "none",
    logger: {},
    resolveGroupActivation: () => true,
    resolveGroupRequireMention: () => false,
    resolveTelegramGroupConfig: () => ({}),
    runtime: {},
    replyToMode: "auto",
    streamMode: "partial",
    textLimit: 4096,
    opts: {},
  } as unknown as Parameters<typeof createTelegramMessageProcessor>[0]);
  const monitor = createTelegramIngressMonitor({
    queue,
    getConfig: () => cfg,
    accountId: "default",
    dispatch: async (claimed) =>
      await processMessage({
        ctx: { message: update.message, update: claimed } as unknown as Parameters<
          typeof processMessage
        >[0]["ctx"],
        allMedia: [],
        storeAllowFrom: [],
        turnContext: { cfg: {}, telegramCfg: {} },
      }),
  });

  try {
    monitor.start();
    // Cancellation spends no budget, so the drain redelivers the row with
    // its prior retry facts instead of dead-lettering it.
    await redelivered.promise;
    expect(dispatchTelegramMessage).toHaveBeenCalledTimes(2);
    await expectRedeliveredWithPriorRetryFacts(queue, eventId);
    await expectCompletedAfter(queue, eventId, () => finishRedelivery.resolve());
  } finally {
    finishRedelivery.resolve();
    await monitor.stop();
  }
}
