import { resolveRequesterPrincipalKey } from "../../agents/requester-origin.js";
import { isPersonTurn, type PersonTurn } from "../../sessions/person-turn.js";
import type { FollowupRun } from "./queue/types.js";

/** The person's own turn this run is. A run the Gateway derives from one is not theirs. */
export function readFollowupPersonTurn(followupRun: FollowupRun): PersonTurn | undefined {
  return followupRun.goalContinuation ||
    followupRun.planFollowup ||
    followupRun.strandedReplyRetry ||
    followupRun.stalledTurnRecovery
    ? undefined
    : followupRun.personTurn;
}

/** Whose own message this run answers, as the turn it may join knows its person. */
export function readFollowupPersonKey(followupRun: FollowupRun): string | undefined {
  return isPersonTurn(readFollowupPersonTurn(followupRun))
    ? resolveRequesterPrincipalKey({
        ...followupRun.run,
        messageChannel: followupRun.originatingChannel,
        operatorAuthority: followupRun.operatorAuthority,
      })
    : undefined;
}

/** Messages answered in one turn stay a person's only when all of them are the same person's. */
export function collectPersonTurns(runs: readonly FollowupRun[]): PersonTurn | undefined {
  const people = new Set(runs.map(readFollowupPersonKey));
  return people.size === 1 && !people.has(undefined) ? {} : undefined;
}
