/** Who a wake asked for in a reply turn is for: decided at the turn's ingress, read at its end. */
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import type { WorkElector } from "../continuation/types.js";
import { getRequesterProfile } from "../requester-profile.js";
import type { MsgContext } from "../templating.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import type { FollowupRun } from "./queue/types.js";

const ORDINARY: WorkElector = { kind: "ordinary" };

/**
 * Names the two ordinary ingresses of a reply turn: the Gateway's own turns (heartbeat, job,
 * event) and a channel sender who holds no operator access. A chat window always belongs to a
 * signed-in person, so one without an authority on its turn lost it. Anything else stays unknown.
 */
export function decideReplyTurnElector(
  ctx: MsgContext,
  turn: {
    opts: InternalGetReplyOptions | undefined;
    provider: string | undefined;
    senderId: string | undefined;
    internalTurnSource: MsgContext["InternalTurnSource"];
  },
): WorkElector | undefined {
  const { opts } = turn;
  if (opts?.workElector || opts?.operatorAuthority || opts?.continuationTrigger === "work-wake") {
    return opts.workElector;
  }
  const profileAuthority = getRequesterProfile(ctx)?.operatorAuthority;
  if (profileAuthority && "refusal" in profileAuthority) {
    return { kind: "person" };
  }
  if (
    turn.internalTurnSource ||
    opts?.scheduledAutomation ||
    opts?.internalEventExecution ||
    opts?.continuationTrigger
  ) {
    return ORDINARY;
  }
  if (isInternalMessageChannel(turn.provider)) {
    return { kind: "person" };
  }
  return turn.provider && turn.senderId ? ORDINARY : undefined;
}

/** Messages answered in one turn leave it ordinary only when each of them was. */
export function collectTurnElectors(
  runs: readonly Pick<FollowupRun, "workElector">[],
): WorkElector | undefined {
  const other = runs.find((run) => run.workElector?.kind !== "ordinary");
  return (other ?? runs[0])?.workElector;
}

/** Who the finished turn was for. Anybody's access found on it outranks an ordinary ingress. */
export function readFollowupElector(followupRun: FollowupRun): WorkElector | undefined {
  const { operatorAuthority, run, workElector } = followupRun;
  if (operatorAuthority) {
    return { kind: "person", authority: operatorAuthority };
  }
  if (workElector?.kind === "person") {
    return workElector;
  }
  if (run.requesterOrigin?.operatorProfileId ?? run.operatorProfileId) {
    return { kind: "person" };
  }
  if (run.senderIsOwner) {
    // A channel owner is checked again by who sent the message.
    const sender = getCommandOwnerAuthority(run)?.channelPrincipal;
    return {
      kind: "person",
      ...(sender ? { source: { kind: "channel-owner", sender: { ...sender } } } : {}),
    };
  }
  // A job made for a person whose role bounds it holds only that bound, not their access.
  if (run.scheduledAutomation?.occurrence.isBoundedByRequester()) {
    return { kind: "person" };
  }
  return workElector;
}
