import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createChannelMessageAdapterFromOutbound } from "../../channels/message/outbound-bridge.js";
import type { ChannelOutboundAdapter } from "../../channels/plugins/types.public.js";
import { dispatchAssembledChannelTurn } from "../../channels/turn/lifecycle.js";
import { createCtx } from "../../channels/turn/run-channel-turn.delivery.test-helpers.js";
import { loadSessionEntry, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import { PlatformMessageNotDispatchedError } from "../../infra/outbound/deliver-types.js";
import { deliverOutboundPayloads } from "../../infra/outbound/deliver.js";
import { recoverPendingDeliveries } from "../../infra/outbound/delivery-queue-recovery.js";
import * as queueStorage from "../../infra/outbound/delivery-queue-storage.js";
import {
  createPendingFinalFixture,
  createRecoveryLog,
  readQueuedEntries,
  readQueuedEntry,
  readQueueStatus,
  setQueuedEntryState,
} from "../../infra/outbound/delivery-queue.test-helpers.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import { dispatchReplyWithBufferedBlockDispatcherCore } from "./provider-dispatcher.js";
import { installRouteReplyFixture } from "./route-reply.fixture.test-support.js";

const ANSWER = "The completed answer";
const NOTICE = "Part of my reply may be missing. Please ask again.";
const chat = { to: "!room:example", accountId: "work", threadId: "thread-7" };

type Attempt = {
  text: string;
  to: string;
  accountId: string | null | undefined;
  threadId: string | number | null | undefined;
  answerRow: string | undefined;
};
type Failure = "uncertain" | "offline" | "after the first part";

describe("the notice about a final that recovery put on hold", () => {
  const fixtures = installRouteReplyFixture(true);

  /** One turn, with the real dispatcher, queue and recovery, on a channel that only fakes its wire. */
  async function runTurn(
    route: "own channel" | "routed",
    fails: (text: string) => Failure | undefined,
  ) {
    const attempts: Attempt[] = [];
    const arrived: string[] = [];
    const ids: string[] = [];
    const outbound: ChannelOutboundAdapter = {
      deliveryMode: "direct",
      deliveryCapabilities: {
        durableFinal: { text: true, thread: true, messageSendingHooks: true },
      },
      sendText: async ({ text, to, accountId, threadId, ...ctx }) => {
        const failure = fails(text);
        if (failure !== "offline") {
          await ctx.onPlatformSendDispatch?.();
        }
        for (const { id } of readQueuedEntries(fixtures.tmpDir())) {
          if (typeof id === "string" && !ids.includes(id)) {
            ids.push(id);
          }
        }
        const answerRow = ids[0] && readQueueStatus(fixtures.tmpDir(), ids[0]);
        attempts.push({ text, to, accountId, threadId, answerRow });
        if (failure === "offline") {
          throw new PlatformMessageNotDispatchedError("offline", {
            cause: undefined,
            retryable: "when_connected",
          });
        }
        if (failure === "after the first part") {
          await ctx.onDeliveryResult?.({ channel: "matrix", messageId: "part-1" });
        }
        if (failure) {
          throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        }
        arrived.push(text);
        return { channel: "matrix", messageId: `sent-${attempts.length}` };
      },
    };
    const plugin = {
      ...createOutboundTestPlugin({ id: "matrix", outbound }),
      message: createChannelMessageAdapterFromOutbound({ id: "matrix", outbound }),
    };
    setActivePluginRegistry(createTestRegistry([{ pluginId: "matrix", source: "test", plugin }]));

    const sessionKey = "agent:main:matrix:direct:room";
    const storePath = path.join(fixtures.tmpDir(), "sessions.json");
    const scope = { sessionKey, storePath };
    const { completion, entry } = createPendingFinalFixture(storePath, "delivery-1", sessionKey, {
      text: ANSWER,
      context: { channel: "matrix", ...chat },
    });
    await replaceSessionEntry(scope, entry);
    const replyResolver = vi.fn(async () =>
      setReplyPayloadMetadata({ text: ANSWER }, { pendingFinalDeliveryCompletion: completion }),
    );
    const ownChannel = vi.fn(async () => ({ visibleReplySent: true }));
    const source = route === "routed" ? "slack" : "matrix";
    await dispatchAssembledChannelTurn({
      cfg: { session: { store: storePath }, plugins: { enabled: false } },
      agentId: "main",
      storePath,
      channel: source,
      accountId: chat.accountId,
      routeSessionKey: sessionKey,
      ctxPayload: createCtx({
        SessionKey: sessionKey,
        Provider: source,
        Surface: source,
        ChatType: "direct",
        AccountId: chat.accountId,
        MessageThreadId: chat.threadId,
        OriginatingChannel: "matrix",
        OriginatingTo: chat.to,
      }),
      recordInboundSession: async () => undefined,
      dispatchReplyWithBufferedBlockDispatcher: dispatchReplyWithBufferedBlockDispatcherCore,
      replyResolver,
      delivery: { deliver: ownChannel, durable: { to: chat.to, threadId: chat.threadId } },
    });
    expect(replyResolver).toHaveBeenCalledOnce();
    expect(ownChannel).not.toHaveBeenCalled();
    const recover = () =>
      recoverPendingDeliveries({
        cfg: {},
        log: createRecoveryLog(),
        stateDir: fixtures.tmpDir(),
        deliver: deliverOutboundPayloads,
      });
    return {
      attempts,
      arrived,
      recover,
      status: (index: number) => readQueueStatus(fixtures.tmpDir(), ids[index] ?? ""),
      row: (index: number) => readQueuedEntry(fixtures.tmpDir(), ids[index] ?? ""),
      expireLease: (index: number) =>
        setQueuedEntryState(fixtures.tmpDir(), ids[index] ?? "", {
          retryCount: 0,
          recoveryState: "unknown_after_send",
          availableAt: 1,
        }),
      owner: () =>
        (loadSessionEntry(scope) as InternalSessionEntry | undefined)?.pendingFinalDelivery
          ?.deliveries?.[0]?.state,
    };
  }

  describe.each(["own channel", "routed"] as const)("%s", (route) => {
    it("arrives once in the same chat while the answer is on hold", async () => {
      const turn = await runTurn(route, (text) => (text === ANSWER ? "uncertain" : undefined));
      expect(turn.attempts).toEqual([
        { text: ANSWER, ...chat, answerRow: "pending" },
        { text: NOTICE, ...chat, answerRow: "held" },
      ]);
      expect(turn.arrived).toEqual([NOTICE]);
      expect(await turn.recover()).toMatchObject({ held: 0, recovered: 0, failed: 0 });
      expect(turn.attempts).toHaveLength(2);
      expect(turn.status(0)).toBe("held");
      expect(turn.row(0)).toMatchObject({
        ...chat,
        recoveryState: "unknown_after_send",
        preparedBatch: { entries: [{ payload: { text: ANSWER } }] },
      });
      expect(turn.owner()).toBe("unknown");
    });

    it("is itself held once, without a notice about the notice", async () => {
      const turn = await runTurn(route, () => "uncertain");
      expect(turn.attempts.map(({ text }) => text)).toEqual([ANSWER, NOTICE]);
      expect(turn.status(0)).toBe("held");
      if (turn.status(1) === "pending") {
        turn.expireLease(1);
        expect(await turn.recover()).toMatchObject({ held: 1 });
      }
      expect(await turn.recover()).toMatchObject({ held: 0, recovered: 0 });
      expect(turn.attempts).toHaveLength(2);
      expect([turn.status(0), turn.status(1)]).toEqual(["held", "held"]);
      expect(turn.owner()).toBe("unknown");
    });

    it("is not sent when the hold cannot be written, and the answer is held later", async () => {
      const write = vi
        .spyOn(queueStorage, "holdUnresolvedOutboundDelivery")
        .mockRejectedValueOnce(new Error("disk full"));
      const turn = await runTurn(route, (text) => (text === ANSWER ? "uncertain" : undefined));
      expect(write).toHaveBeenCalledOnce();
      expect(turn.attempts.map(({ text }) => text)).toEqual([ANSWER]);
      expect(turn.status(0)).toBe("pending");
      expect(turn.owner()).toBe("unknown");
      turn.expireLease(0);
      expect(await turn.recover()).toMatchObject({ held: 1, recovered: 0 });
      expect(turn.status(0)).toBe("held");
      expect(turn.attempts).toHaveLength(1);
    });

    it("is not sent while the answer waits to be sent again", async () => {
      const turn = await runTurn(route, (text) => (text === ANSWER ? "offline" : undefined));
      expect(turn.attempts.map(({ text }) => text)).toEqual([ANSWER]);
      expect(turn.status(0)).toBe("pending");
      expect(turn.owner()).toBe("queued");
    });

    it("still follows an answer of which only a part arrived", async () => {
      const turn = await runTurn(route, (text) =>
        text === ANSWER ? "after the first part" : undefined,
      );
      expect(turn.attempts.map(({ text }) => text)).toEqual([ANSWER, NOTICE]);
      expect(turn.arrived).toEqual([NOTICE]);
    });
  });
});
