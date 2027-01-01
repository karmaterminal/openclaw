import { describe, expect, it } from "vitest";
import { collectPersonTurns, readFollowupPersonTurn } from "./followup-person-turn.js";
import type { FollowupRun } from "./queue/types.js";

const run = (senderId: string, fields: Partial<FollowupRun> = {}) =>
  ({
    run: { senderId, messageProvider: "discord" },
    originatingChannel: "discord",
    personTurn: {},
    ...fields,
  }) as FollowupRun;

describe("whose turn a queued run is", () => {
  it("keeps one person's messages theirs when one turn answers them", () => {
    expect(collectPersonTurns([run("555")])).toEqual({});
    expect(collectPersonTurns([run("555"), run("555")])).toEqual({});
  });

  it.each([
    ["another person's message", run("777")],
    ["an automatic message", run("555", { personTurn: undefined })],
    ["a message something else joined", run("555", { personTurn: { joinedByOther: true } })],
  ])("is nobody's when %s is answered with it", (_name, other) => {
    expect(collectPersonTurns([run("555"), other])).toBeUndefined();
    expect(collectPersonTurns([other, run("555")])).toBeUndefined();
  });

  it.each(["goalContinuation", "planFollowup", "strandedReplyRetry", "stalledTurnRecovery"])(
    "is nobody's when the Gateway derived it: %s",
    (field) => {
      expect(readFollowupPersonTurn(run("555", { [field]: {} }))).toBeUndefined();
    },
  );
});
