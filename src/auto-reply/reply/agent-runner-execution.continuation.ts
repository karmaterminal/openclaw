// Continuation (karmaterminal): the settled turn outcome carries the fallback cycle's continuation
// outputs. Split from agent-runner-execution.ts to keep that upstream file under its line cap.
import type { AgentFallbackCycleResult } from "./agent-runner-fallback-cycle.types.js";

type CompletedFallbackCycle = Extract<AgentFallbackCycleResult, { kind: "completed" }>;

/** The continue_work requests, compaction trace and raw continuation text of a completed cycle. */
export function continuationCycleOutputs(cycle: CompletedFallbackCycle) {
  return {
    compactionTraceparent: cycle.compactionTraceparent,
    continueWorkRequests: cycle.continueWorkRequests,
    rawContinuationText: cycle.rawContinuationText,
  };
}
