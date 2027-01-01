import { captureOrdinaryOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.js";
/** Who a wake asked for in a reply turn is for: decided at the turn's ingress, read at its end. */
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import type { WorkElector } from "../continuation/types.js";
import { savedRequesterKey } from "../continuation/work-operator-grant.js";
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

const savedSource = (elector: WorkElector | undefined) =>
  elector?.kind !== "person"
    ? undefined
    : elector.authority
      ? captureOrdinaryOperatorRecoverySource(elector.authority)
      : elector.source;

/** Tells people apart; a message of unknown origin is nobody else's. */
const personKey = (elector: WorkElector | undefined): string =>
  elector?.kind !== "person"
    ? "unknown"
    : (savedRequesterKey(savedSource(elector)) ??
      `unchecked:${elector.authority?.profileId ?? ""}`);

/** Nobody can be named whose access decides, so the turn's later work is refused, with a notice. */
const UNDECIDABLE: WorkElector = { kind: "person", startOnly: true };

/**
 * Who a turn that answers several messages was for, judged by each message's own sender before the
 * turn drops them (`keepsSender` is false then):
 *   - ordinary only when every message was;
 *   - one person's messages in a turn that still is theirs: as in any turn of theirs;
 *   - one person, beside ordinary senders or in a turn that dropped them: `startOnly`;
 *   - two people, or anybody unknown beside others: undecidable, never ordinary.
 * The sender is the one each message was queued for, so it holds for any number of messages.
 */
export function collectTurnElectors(
  runs: readonly FollowupRun[],
  keepsSender: boolean,
): WorkElector | undefined {
  const electors = runs.map(readFollowupElector);
  const others = electors.filter((elector) => elector?.kind !== "ordinary");
  if (others.length === 0) {
    return ORDINARY;
  }
  const people = new Set(others.map(personKey));
  if (keepsSender && people.size === 1 && others.length === runs.length) {
    return (runs.find((run) => run.workElector?.kind !== "ordinary") ?? runs[0])?.workElector;
  }
  const source = savedSource(others[0]);
  return people.size === 1 && savedRequesterKey(source) !== undefined
    ? { kind: "person", source, startOnly: true }
    : UNDECIDABLE;
}

/** Who the finished turn was for. Anybody's access found on it outranks an ordinary ingress. */
export function readFollowupElector(followupRun: FollowupRun): WorkElector | undefined {
  const { operatorAuthority, run, workElector } = followupRun;
  if (workElector?.kind === "person" && workElector.startOnly) {
    return workElector;
  }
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
