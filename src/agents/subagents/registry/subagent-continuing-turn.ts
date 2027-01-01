/**
 * The turns this process starts for a sub-agent's run to go on in, before the run's record names
 * them: it takes the review of a helper's result over only once that turn has ended, and with
 * several helpers not at all. Only the code that starts such a turn lists it, for a record it
 * holds; whoever is behind that record then answers for the turn. An id that is not listed here
 * proves nothing.
 */
import { resolveGlobalMap } from "../../../shared/global-singleton.js";
import { resolveSubagentChildAuthority } from "./subagent-child-owner-match.js";
import { getSubagentRunsForChildSession, subagentRuns } from "./subagent-registry-memory.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { compareSubagentRunGeneration, isSameSubagentTask } from "./subagent-run-generation.js";

type ContinuedRun = Pick<
  SubagentRunRecord,
  "runId" | "taskRunId" | "childSessionKey" | "childAgentId"
>;

const continuing = resolveGlobalMap<string, ContinuedRun>(
  Symbol.for("openclaw.subagentContinuingTurns"),
  "close-and-restart",
);

/** Whether the run has this turn for its own: its record names it, or it was started for it. */
export function isTurnOfSubagentRun(run: ContinuedRun, turnRunId: string | undefined): boolean {
  if (turnRunId === undefined || run.runId === turnRunId) {
    return run.runId === turnRunId;
  }
  const continued = continuing.get(turnRunId);
  return (
    continued !== undefined &&
    continued.childSessionKey === run.childSessionKey &&
    continued.childAgentId === run.childAgentId &&
    isSameSubagentTask(run, continued)
  );
}

/** Lists a turn that is about to start for this run; it is forgotten with the run's record. */
export function noteContinuingSubagentTurn(turnRunId: string, run: ContinuedRun): void {
  for (const [id, other] of continuing) {
    const rows = [...getSubagentRunsForChildSession(other.childSessionKey, other.childAgentId)];
    if (!rows.some((row) => isSameSubagentTask(row, other))) {
      continuing.delete(id);
    }
  }
  const { runId, taskRunId, childSessionKey, childAgentId } = run;
  continuing.set(turnRunId, { runId, taskRunId, childSessionKey, childAgentId });
}

/**
 * Lists the turn that hands a helper's result to the sub-agent that asked for it, if the run that
 * started the helper is the session's current one and still has its own result to give.
 */
export function noteHelperResultTurn(turn: {
  runId: string;
  helperRunId: string;
  sessionKey: string;
  sessionId: string;
  lifecycleRevision: string | null;
}): void {
  const helper = subagentRuns.get(turn.helperRunId);
  const startedIn = helper?.requesterTurnRunId;
  if (!helper || !startedIn || helper.requesterSessionKey !== turn.sessionKey) {
    return;
  }
  const rows = [...getSubagentRunsForChildSession(turn.sessionKey, helper.requesterAgentId)];
  const run = rows.find(
    (row) => !rows.some((other) => compareSubagentRunGeneration(other, row) > 0),
  );
  if (
    !run ||
    !(isTurnOfSubagentRun(run, startedIn) || isSameSubagentTask(run, { runId: startedIn })) ||
    run.cleanupCompletedAt !== undefined ||
    run.delivery?.status === "delivered" ||
    run.suppressCompletionDelivery ||
    run.killIntent ||
    run.killReconciliation ||
    resolveSubagentChildAuthority(run, {
      sessionId: turn.sessionId,
      lifecycleRevision: turn.lifecycleRevision ?? undefined,
    }).status !== "verified"
  ) {
    return;
  }
  noteContinuingSubagentTurn(turn.runId, run);
}
