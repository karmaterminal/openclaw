import { getGatewayToolCallerIdentity } from "../../../agents/tools/gateway-caller-context.js";
import {
  isGatewayOwnInvocation,
  readDelegateStart,
} from "../../../gateway/operator-invocation-authority.js";
import { isPersonTurnRunning } from "../../../sessions/person-turn.js";
import { isSubagentSessionKey } from "../../../sessions/session-key-utils.js";
import { isTurnOfSubagentRun } from "./subagent-continuing-turn.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

/**
 * Whether this turn is the sub-agent's own run, the only one its record answers for, or one this
 * process started for that run to go on in. Any other later turn of its session is somebody
 * else's, even when it took the finished run's record over.
 */
export function isSubagentOwnRun(
  run: SubagentRunRecord | undefined,
  turnRunId: string | undefined,
): run is SubagentRunRecord {
  return run !== undefined && isTurnOfSubagentRun(run, turnRunId) && !run.isFollowUpTurn;
}

/** Whether nobody is behind a sub-agent's own run. */
export function isSubagentRunOrdinary(run: SubagentRunRecord): boolean {
  return !run.requesterOperatorSource && !run.requesterAuthorityMissing;
}

/**
 * Whether a run launched here without a captured source may still have a person behind it. Only
 * the launch can see that, so its record says it for whatever the run elects later.
 */
export function isLaunchMissingRequesterAuthority(params: {
  requesterSessionKey: string;
  requesterTurnRunId?: string;
  childSessionKey: string;
  requesterRuns: () => Iterable<SubagentRunRecord>;
}): boolean {
  const { requesterSessionKey } = params;
  const start = readDelegateStart(requesterSessionKey);
  if (start) {
    return start.electedForPerson;
  }
  if (!isGatewayOwnInvocation()) {
    return true;
  }
  if (
    !isSubagentSessionKey(requesterSessionKey) ||
    requesterSessionKey === params.childSessionKey
  ) {
    return false;
  }
  const caller = getGatewayToolCallerIdentity();
  const turnRunId =
    params.requesterTurnRunId ??
    (caller?.sessionKey === requesterSessionKey ? caller.operationalRunInstance?.runId : undefined);
  if (isPersonTurnRunning(turnRunId)) {
    return false;
  }
  const own = [...params.requesterRuns()].find((run) => isSubagentOwnRun(run, turnRunId));
  return !own || !isSubagentRunOrdinary(own);
}
