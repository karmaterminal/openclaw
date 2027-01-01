import { describe, expect, it } from "vitest";
import type { MsgContext } from "../templating.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import { collectTurnElectors, decideReplyTurnElector } from "./turn-elector.js";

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

  it.each([
    ["every message was ordinary", [ORDINARY, ORDINARY], ORDINARY],
    ["one came from a person", [ORDINARY, LOST], LOST],
    ["one is of unknown origin", [ORDINARY, undefined], undefined],
  ] as const)("is ordinary for collected messages only if all were: %s", (_case, each, elector) => {
    expect(collectTurnElectors(each.map((workElector) => ({ workElector })))).toEqual(elector);
  });
});
