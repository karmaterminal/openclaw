import os from "node:os";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { useLocalStateOwnerFixture } from "../../cli/local-state-owner.fixture.test-support.js";
import { channelsHeldHandlers } from "../../gateway/server-methods/channels-held.js";
import { seedDeliveryQueueEntry } from "../../infra/delivery-queue-sqlite.test-support.js";
import { captureDeliveryQueueStateContext } from "../../infra/delivery-queue-state-context.js";
import { deliverOutboundPayloadsInternal } from "../../infra/outbound/deliver.js";
import { recoverPendingDeliveries } from "../../infra/outbound/delivery-queue-recovery.js";
import {
  claimDeliveryPlatformSendAttempt,
  enqueueDelivery,
  holdUnresolvedOutboundDelivery,
  markDeliveryPlatformSendAttemptStarted,
  reserveDeliveryAttempt,
} from "../../infra/outbound/delivery-queue-storage.js";
import {
  createQueueMedia,
  createRecoveryLog,
} from "../../infra/outbound/delivery-queue.test-helpers.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { defaultRuntime } from "../../runtime.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import {
  channelsHeldCloseCommand,
  channelsHeldDeleteCommand,
  channelsHeldListCommand,
  channelsHeldResendCommand,
  channelsHeldShowCommand,
  HELD_RESEND_WARNING,
} from "./held.js";

const fixture = useLocalStateOwnerFixture(channelsHeldHandlers);

const CHANNEL = "matrix";
const TARGET = "!synthetic-recipient:example";
const TEXT = "synthetic held text";
const RAW_ERROR = `400: cannot send "${TEXT}" to ${TARGET}`;
const REASON = "sending was interrupted before the channel confirmed it";
const LEAK = /synthetic held text|second part|synthetic-recipient|cannot send/;
const ATTACHMENT = "synthetic attachment";

describe("openclaw channels held", () => {
  const log = vi.fn();
  const writeJson = vi.fn();
  let arrivals: string[] = [];
  let unclear = false;
  beforeEach(() => {
    log.mockReset();
    writeJson.mockReset();
    vi.spyOn(defaultRuntime, "log").mockImplementation(log);
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation(writeJson);
    arrivals = [];
    unclear = false;
    const plugin = createOutboundTestPlugin({
      id: CHANNEL,
      outbound: {
        deliveryMode: "direct",
        sendText: async ({ text }) => {
          arrivals.push(text);
          if (unclear) {
            throw Object.assign(new Error(`read ECONNRESET: ${RAW_ERROR}`), { code: "ECONNRESET" });
          }
          return { channel: CHANNEL, messageId: `arrival-${arrivals.length}` };
        },
      },
    });
    setActivePluginRegistry(createTestRegistry([{ pluginId: CHANNEL, source: "test", plugin }]));
    return () => setActivePluginRegistry(createTestRegistry([]));
  });

  const printed = () => log.mock.calls.flat().join("\n");
  const stateDir = () => {
    const dir = process.env.OPENCLAW_STATE_DIR;
    assert(dir);
    return dir;
  };

  /** A Gateway start: the databases reopen and delivery recovery runs as it does at startup. */
  async function restart() {
    await closeStateDatabaseForTest();
    await recoverPendingDeliveries(
      {
        cfg: {},
        log: createRecoveryLog(),
        deliver: deliverOutboundPayloadsInternal,
        stateDir: stateDir(),
      },
      deliverOutboundPayloadsInternal,
      captureDeliveryQueueStateContext(stateDir()),
    );
  }

  async function holdMessage(
    payloads: ReplyPayload[] = [{ text: TEXT }],
    options: { accountId?: string; confirmed?: Record<number, string[]> } = {},
  ) {
    const id = await enqueueDelivery(
      {
        channel: CHANNEL,
        to: TARGET,
        accountId: options.accountId ?? "ops",
        session: { key: "agent:main:main", agentId: "main" },
        payloads,
        requiresProducerClaim: true,
      },
      stateDir(),
    );
    const claim = await claimDeliveryPlatformSendAttempt(id, stateDir());
    assert(claim);
    await reserveDeliveryAttempt(id, 5, stateDir(), claim);
    await markDeliveryPlatformSendAttemptStarted(id, stateDir(), undefined, claim);
    assert(
      await holdUnresolvedOutboundDelivery(
        {
          id,
          platformSendAttemptId: claim,
          owned: true,
          reason: `uncertain platform send: delivery interrupted before a conclusive receipt: ${RAW_ERROR}`,
          confirmedPayloadIds: options.confirmed,
        },
        stateDir(),
        captureDeliveryQueueStateContext(stateDir()),
      ),
    );
    await restart();
    return id;
  }

  it("lists held messages without their text, target or channel error", async () => {
    const media = await createQueueMedia(stateDir(), "000000001738", ATTACHMENT);
    const first = await holdMessage([{ text: TEXT, mediaUrl: media }, { text: "second part" }]);
    const second = await holdMessage([{ text: TEXT }], { accountId: "other" });
    const row = { queue: "outbound-prepared-v1", channel: CHANNEL, reason: REASON };
    const times = { queuedAt: expect.any(Number), heldAt: expect.any(Number) };

    await channelsHeldListCommand({ json: true });
    expect(writeJson.mock.calls).toEqual([
      [
        {
          store: { engine: "sqlite", path: resolveOpenClawStateSqlitePath(process.env) },
          total: 2,
          oldestHeldAt: expect.any(Number),
          oldestQueuedAt: expect.any(Number),
          keptAttachments: { files: 1, bytes: ATTACHMENT.length },
          heldDeliveries: [
            { ...row, ...times, id: first, accountId: "ops", payloadCount: 2, attachmentCount: 1 },
            {
              ...row,
              ...times,
              id: second,
              accountId: "other",
              payloadCount: 1,
              attachmentCount: 0,
            },
          ],
        },
      ],
    ]);

    await channelsHeldListCommand({});
    await channelsHeldListCommand({ account: "other" });
    const lines = log.mock.calls.flat();
    expect(lines).toContain(`Held messages (2)`);
    expect(lines).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^- ${first}: ${REASON}; channel=matrix; account=ops; held .* ago; attachments=1$`,
        ),
      ),
    );
    expect(lines).toContainEqual(
      expect.stringMatching(/^2 held\. Oldest held .* ago\. Kept attachments: 1 file, 20 B\.$/),
    );
    expect(lines).toContain(`Held messages (1)`);
    expect(lines).toContainEqual(
      expect.stringMatching(/^1 held\. Oldest held .* ago\. Kept attachments: 0 files, 0 B\.$/),
    );
    expect(lines.filter((line) => line.startsWith(`- ${first}:`))).toHaveLength(1);
    expect(printed() + JSON.stringify(writeJson.mock.calls)).not.toMatch(LEAK);
  });

  it("shows the whole record, its receipts, and unknown for evidence it lacks", async () => {
    const id = await holdMessage([{ text: TEXT }, { text: "second part" }], {
      confirmed: { 0: ["receipt-1"] },
    });
    await channelsHeldShowCommand(id, {});
    const output = printed();
    expect(output).toContain(`Target: ${TARGET}`);
    expect(output).toContain("Session: agent:main:main");
    expect(output).toContain(`Reason: ${REASON}`);
    expect(output).toContain(
      `Channel error: uncertain platform send: delivery interrupted before a conclusive receipt: ${RAW_ERROR}`,
    );
    expect(output).toContain("Receipts from the channel: part 1: receipt-1");
    expect(output).toContain(`[1] text: ${TEXT}`);
    expect(output).toContain("[2] text: second part");
    expect(output).toMatch(/send started: \d{4}-\d\d-\d\dT/);
    expect(output).toMatch(/became uncertain: \d{4}-\d\d-\d\dT/);
    expect(output).toMatch(
      /Next: openclaw channels held close\|resend\|delete .* --revision [0-9a-f]{16}/,
    );

    log.mockReset();
    const olderHold = {
      id: "older-hold",
      enqueuedAt: 1_000,
      retryCount: 0,
      payloads: [{ text: TEXT }],
    };
    seedDeliveryQueueEntry({
      queueName: "outbound-legacy-preparing-v1",
      status: "held",
      entry: olderHold,
    });
    await channelsHeldShowCommand("older-hold", {});
    const older = printed();
    for (const label of ["Channel", "Account", "Target", "Agent", "Session", "Channel error"]) {
      expect(older).toContain(`${label}: unknown`);
    }
    for (const label of ["last attempt", "send started", "became uncertain"]) {
      expect(older).toContain(`${label}: unknown`);
    }
    expect(older).toContain("Receipts from the channel: none. Whether any part arrived is unknown");
  });

  it("asks for a note or a confirmation and refuses a record that changed", async () => {
    const id = await holdMessage();
    await expect(channelsHeldCloseCommand(id, {})).rejects.toThrow("--note is required");
    for (const command of [channelsHeldResendCommand, channelsHeldDeleteCommand]) {
      await expect(command(id, {})).rejects.toThrow("wasn't confirmed, so nothing changed.");
      await expect(command(id, { json: true })).rejects.toThrow("or add --yes.");
    }
    await expect(
      channelsHeldResendCommand(id, { yes: true, revision: "0000000000000000" }),
    ).rejects.toThrow(`Held message ${id} changed after it was read`);
    await restart();
    expect(arrivals).toEqual([]);
    expect(printed()).toContain(HELD_RESEND_WARNING);
  });

  it("resends once through a running Gateway, and a retry after a lost answer finds it", async () => {
    await fixture.startOwner();
    const [first, lost] = [await holdMessage(), await holdMessage()];
    await channelsHeldResendCommand(first, { yes: true });
    const [, resendId] = /Resent held message .* as new message (\S+)\./.exec(printed()) ?? [];
    assert(resendId);
    expect(printed()).toContain(`New message ${resendId}: sent.`);
    expect(arrivals).toEqual([TEXT]);

    fixture.transport.failReply = true;
    await expect(channelsHeldResendCommand(lost, { yes: true })).rejects.toThrow(
      `inspect openclaw channels held show ${lost}`,
    );
    expect(arrivals).toEqual([TEXT, TEXT]);
    fixture.transport.failReply = false;
    await channelsHeldResendCommand(lost, { json: true });
    const [retry] = writeJson.mock.calls[0] ?? [];
    expect(retry).toMatchObject({
      warning: HELD_RESEND_WARNING,
      record: {
        status: "resent",
        repeated: true,
        id: lost,
        closure: { by: os.userInfo().username },
      },
      delivery: { attempted: true, status: "completed" },
    });
    expect(fixture.transport.request.mock.calls.map(([call]) => call.method)).toEqual([
      "channels.held.resend",
      "channels.held.resend",
      "channels.held.resend",
    ]);
    await restart();
    expect(arrivals).toEqual([TEXT, TEXT]);
  });

  it("names the new held message when the resend's outcome is unclear", async () => {
    await fixture.startOwner();
    const id = await holdMessage();
    unclear = true;
    await channelsHeldResendCommand(id, { yes: true });
    const [, resendId] = /Resent held message .* as new message (\S+)\./.exec(printed()) ?? [];
    assert(resendId);
    expect(printed()).toContain(
      `New message ${resendId}: held, because the channel didn't confirm it either.`,
    );
    expect(printed()).toContain(`Inspect it with openclaw channels held show ${resendId}.`);
    await channelsHeldListCommand({ json: true });
    const [listed] = writeJson.mock.calls[0] ?? [];
    expect(listed).toMatchObject({
      total: 1,
      heldDeliveries: [{ id: resendId, reason: expect.any(String) }],
    });
    expect(arrivals).toEqual([TEXT]);
  });

  it("works offline while the Gateway is stopped, and the next start sends a resend once", async () => {
    const [closed, deleted, resent] = [
      await holdMessage(),
      await holdMessage(),
      await holdMessage(),
    ];
    await channelsHeldCloseCommand(closed, { note: "the reader confirmed it" });
    await channelsHeldDeleteCommand(deleted, { yes: true });
    await channelsHeldResendCommand(resent, { yes: true });
    expect(fixture.transport.request).not.toHaveBeenCalled();
    expect(arrivals).toEqual([]);
    const output = printed();
    expect(output).toContain(
      `held message ${closed} without sending it. Closing doesn't mean it was delivered.`,
    );
    expect(output).toContain(`held message ${deleted} and its content. It wasn't sent.`);
    expect(output).toMatch(/New message \S+ is queued\. The Gateway sends it when it starts\./);

    await restart();
    await restart();
    expect(arrivals).toEqual([TEXT]);
    log.mockReset();
    await channelsHeldListCommand({});
    expect(printed()).toContain("No held messages.");
  });
});
