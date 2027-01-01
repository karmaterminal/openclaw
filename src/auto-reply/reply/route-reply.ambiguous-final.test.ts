import { describe, expect, it } from "vitest";
import { createChannelMessageAdapterFromOutbound } from "../../channels/message/outbound-bridge.js";
import type { ChannelOutboundAdapter } from "../../channels/plugins/types.public.js";
import {
  loadPendingDeliveries,
  readQueueStatus,
} from "../../infra/outbound/delivery-queue.test-helpers.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { installRouteReplyFixture } from "./route-reply.fixture.test-support.js";
import { routeReply } from "./route-reply.js";

function connectionResetAfterWrite() {
  return Object.assign(new Error("Network request for 'sendRichMessage' failed!"), {
    cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" }),
  });
}

describe("routed final replies after an ambiguous transport failure", () => {
  const fixtures = installRouteReplyFixture(true);

  function register() {
    const visible: string[] = [];
    let attempts = 0;
    let queueId = "";
    const outbound: ChannelOutboundAdapter = {
      deliveryMode: "direct",
      sendText: async ({ text, onPlatformSendDispatch }) => {
        await onPlatformSendDispatch?.();
        [{ id: queueId = "" } = {}] = await loadPendingDeliveries(fixtures.tmpDir());
        if (attempts++ === 0) {
          throw connectionResetAfterWrite();
        }
        visible.push(text);
        return { channel: "matrix", messageId: `sent-${attempts}` };
      },
    };
    const message = createChannelMessageAdapterFromOutbound({ id: "matrix", outbound });
    const plugin = { ...createOutboundTestPlugin({ id: "matrix", outbound }), message };
    setActivePluginRegistry(createTestRegistry([{ pluginId: "matrix", source: "test", plugin }]));
    return {
      visible,
      attempts: () => attempts,
      status: () => readQueueStatus(fixtures.tmpDir(), queueId),
    };
  }

  const route = (replyKind: "final" | "tool") =>
    routeReply({
      payload: { text: "The review of 40782's new render failed after about 10 minutes." },
      channel: "matrix",
      to: "!room:example",
      sessionKey: "agent:main:matrix:group:room",
      cfg: {},
      replyKind,
      assertCurrent: () => undefined,
    });

  it("holds a routed exec-completion final instead of sending it again", async () => {
    const channel = register();
    const result = await route("final");
    expect(result).toMatchObject({
      ok: false,
      delivered: false,
      ambiguous: true,
      queueCustody: "released",
    });
    expect(channel.attempts()).toBe(1);
    expect(channel.visible).toEqual([]);
    expect(await loadPendingDeliveries(fixtures.tmpDir())).toEqual([]);
    expect(channel.status()).toBe("held");
  });

  it("does not blindly replay a non-final reply", async () => {
    const channel = register();
    const result = await route("tool");
    expect(result).toMatchObject({ ok: false, delivered: false, ambiguous: true });
    expect(channel.attempts()).toBe(1);
  });
});
