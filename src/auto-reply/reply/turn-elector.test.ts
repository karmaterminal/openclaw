import { describe, expect, it } from "vitest";
import { bindCommandOwnerAuthority } from "../command-owner-authority.js";
import type { WorkElector } from "../continuation/types.js";
import type { MsgContext } from "../templating.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import type { FollowupRun } from "./queue/types.js";
import {
  collectTurnElectors,
  decideReplyTurnElector,
  readFollowupElector,
} from "./turn-elector.js";

const ORDINARY = { kind: "ordinary" } as const;
const LOST = { kind: "person" } as const;

const decide = (turn: {
  opts?: Partial<InternalGetReplyOptions>;
  provider?: string;
  senderId?: string;
  internalTurnSource?: MsgContext["InternalTurnSource"];
}) =>
  decideReplyTurnElector(
    {},
    {
      opts: turn.opts as InternalGetReplyOptions | undefined,
      provider: turn.provider,
      senderId: turn.senderId,
      internalTurnSource: turn.internalTurnSource,
    },
  );

describe("who a reply turn is for", () => {
  it.each([
    ["a heartbeat", { internalTurnSource: "heartbeat" }, ORDINARY],
    ["a helper's return", { opts: { continuationTrigger: "delegate-return" } }, ORDINARY],
    ["a channel sender without access", { provider: "discord", senderId: "901" }, ORDINARY],
    ["a channel message without a sender", { provider: "discord" }, undefined],
    ["a chat window with no authority", { provider: "webchat", senderId: "ada" }, LOST],
    ["a wake, as its record says", { opts: { workElector: LOST } }, LOST],
    [
      "a wake whose record says nothing",
      { internalTurnSource: "event", opts: { continuationTrigger: "work-wake" } },
      undefined,
    ],
    ["a turn nothing is known about", {}, undefined],
  ] satisfies Array<[string, Parameters<typeof decide>[0], unknown]>)(
    "is decided by its ingress: %s",
    (_turn, facts, elector) => {
      expect(decide(facts)).toEqual(elector);
    },
  );
});

/**
 * Synthetic: no real path brings different senders here, because the queue only collects messages
 * with the same sender and the same authority. The real-queue tests for that are in
 * continuation-operator.postgres.test.ts, "messages that waited for a running turn".
 */
describe("the rule for messages answered in one turn (synthetic batches)", () => {
  const from = (senderId: string) => {
    const run = { senderIsOwner: true } as FollowupRun["run"];
    bindCommandOwnerAuthority(run, {
      isCurrent: () => true,
      channelPrincipal: { channelId: "slack", accountId: "team", senderId },
    });
    return { workElector: ORDINARY, run } as FollowupRun;
  };
  const message = (workElector?: WorkElector) => ({ workElector, run: {} }) as FollowupRun;
  const tiedTo = (senderId: string) => ({
    kind: "person",
    startOnly: true,
    source: {
      kind: "channel-owner",
      sender: { channelId: "slack", accountId: "team", senderId },
    },
  });
  const REFUSED = { kind: "person", startOnly: true };
  it.each([
    ["ordinary senders", [message(ORDINARY), message(ORDINARY)], true, ORDINARY],
    ["an owner and an ordinary sender", [from("900"), message(ORDINARY)], true, tiedTo("900")],
    ["an ordinary sender and an owner", [message(ORDINARY), from("900")], false, tiedTo("900")],
    ["one owner, whose turn dropped them", [from("900"), from("900")], false, tiedTo("900")],
    // The collected turn names them itself, as any turn of theirs does.
    ["one owner, whose turn is still theirs", [from("900"), from("900")], true, ORDINARY],
    ["two owners", [from("900"), from("902")], true, REFUSED],
    ["two owners, whose turn dropped them", [from("900"), from("902")], false, REFUSED],
    ["an owner and somebody unknown", [from("900"), message()], true, REFUSED],
    ["an ordinary sender and somebody unknown", [message(ORDINARY), message()], true, REFUSED],
    ["a lost sign-in and an ordinary sender", [message(LOST), message(ORDINARY)], true, REFUSED],
    ["a lost sign-in and somebody unknown", [message(LOST), message()], true, REFUSED],
    ["nobody known", [message(), message()], true, undefined],
  ] as const)("judges %s", (_who, runs, keepsSender, elector) => {
    expect(collectTurnElectors(runs, keepsSender)).toEqual(elector);
  });

  it("lets nothing on the collected turn outrank a tie or a refusal", () => {
    const run = from("900");
    for (const elector of [tiedTo("902"), REFUSED] as WorkElector[]) {
      expect(readFollowupElector({ ...run, workElector: elector })).toEqual(elector);
    }
  });
});
