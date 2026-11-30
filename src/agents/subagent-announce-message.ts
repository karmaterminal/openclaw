import type { DeliveryContext } from "../utils/delivery-context.types.js";
import { formatAgentInternalEventsForPrompt, type AgentInternalEvent } from "./internal-events.js";
import { describeChildrenEndedWithoutResult } from "./subagents/announce/subagent-announce.requester-settle-message.js";
import {
  buildSubagentPrivateCompletionInstruction,
  SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION,
} from "./subagents/completion/subagent-completion-instructions.js";
import type { subagentWorkerOutcomeStatus } from "./subagents/registry/subagent-lifecycle-events.js";
import type { SubagentRunOutcome } from "./subagents/subagent-run-outcome.types.js";

function buildAnnounceReplyInstruction(params: {
  requesterIsSubagent: boolean;
  requesterOrigin: DeliveryContext | undefined;
  completionTarget?: "parent";
  modelRouteChange?: string;
  preserveModelRouteNotice?: boolean;
}): string {
  const modelRouteInstruction = !params.modelRouteChange
    ? ""
    : params.preserveModelRouteNotice
      ? " Preserve any runtime-authored model-route change notice in your update."
      : " Keep runtime-authored model-route change notices internal on this shared surface.";
  if (params.completionTarget === "parent") {
    return buildSubagentPrivateCompletionInstruction(params.requesterOrigin);
  }
  if (params.requesterIsSubagent) {
    return `${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION} Convert the reviewed outcome into a concise internal orchestration update for your parent agent in your own words.${modelRouteInstruction} Keep this internal context private (don't mention system/log/stats/session details or announce type).`;
  }
  return `A completed subagent task is ready for parent review. ${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION}${modelRouteInstruction} Otherwise send a truthful user-facing update unless this exact result is already visible to the user in this same turn. Keep this internal context private (don't mention system/log/stats/session details or announce type), and do not copy the internal event text verbatim.`;
}

function buildAnnounceSteerMessage(events: AgentInternalEvent[]): string {
  return (
    formatAgentInternalEventsForPrompt(events) ||
    "A background task finished. Process the completion update now."
  );
}

export function buildSubagentAnnounceMessages(params: {
  requesterIsSubagent: boolean;
  requesterOrigin: DeliveryContext | undefined;
  completionTarget?: "parent";
  childSessionKey: string;
  childSessionId: string;
  taskLabel: string;
  outcome: SubagentRunOutcome;
  /** Upstream's `subagentWorkerOutcomeStatus`: killed, interrupted, or the outcome's status. */
  workerStatus: ReturnType<typeof subagentWorkerOutcomeStatus>;
  findings: string;
  noVisibleResult?: boolean;
  statsLine?: string;
  modelRouteChange?: string;
  preserveModelRouteNotice?: boolean;
}): {
  internalEvents: AgentInternalEvent[];
  triggerMessage: string;
} {
  const { outcome, workerStatus } = params;
  // A killed child produces no further output, so its notice never waits for one.
  const killed = workerStatus === "killed";
  const statusLabel = killed
    ? describeChildrenEndedWithoutResult([params.taskLabel])
    : {
        ok: "completed; ready for parent review",
        timeout: outcome.error ? `timed out: ${outcome.error}` : "timed out",
        error: `failed: ${outcome.error || "unknown error"}`,
        unknown: outcome.error || "worker outcome unknown",
        interrupted: outcome.error || "worker outcome unknown",
      }[workerStatus];
  const replyInstruction = buildAnnounceReplyInstruction(params);
  const internalEvents: AgentInternalEvent[] = [
    {
      type: "task_completion",
      source: "subagent",
      announceType: "subagent task",
      childSessionKey: params.childSessionKey,
      childSessionId: params.childSessionId,
      taskLabel: params.taskLabel,
      // The internal event contract has no killed or interrupted status: keep the
      // recorded producer status for a stop, unknown for a restart, as before.
      status: killed ? outcome.status : workerStatus === "interrupted" ? "unknown" : workerStatus,
      statusLabel,
      result: params.findings,
      ...(params.noVisibleResult ? { noVisibleResult: true } : {}),
      modelRouteChange: params.modelRouteChange,
      statsLine: params.statsLine,
      replyInstruction,
    },
  ];
  return { internalEvents, triggerMessage: buildAnnounceSteerMessage(internalEvents) };
}
