import { notifyContinueWorkElectionsDropped } from "../../agents/command/attempt-execution.continue-work.js";
import type { ContinueWorkRequest } from "../continuation/types.js";

/** Requests whose turn reached scheduling, which reports its own outcome. */
const decidedRequests = new WeakSet<ContinueWorkRequest>();

export function markContinueWorkRequestsDecided(requests: readonly ContinueWorkRequest[]): void {
  for (const request of requests) {
    decidedRequests.add(request);
  }
}

/**
 * The tool answered "scheduled" while the turn ran, but the work is saved only once the turn
 * settles. A turn that fails to settle schedules nothing, so its session is told.
 */
export async function withContinueWorkElectionNotice<T>(
  params: { sessionKey: string | undefined; requests: readonly ContinueWorkRequest[] | undefined },
  settle: () => Promise<T>,
): Promise<T> {
  try {
    return await settle();
  } catch (error) {
    const lost = params.requests?.filter((request) => !decidedRequests.has(request)) ?? [];
    if (params.sessionKey && lost.length > 0) {
      markContinueWorkRequestsDecided(lost);
      for (const request of lost) {
        request.operatorContinuation?.release();
      }
      notifyContinueWorkElectionsDropped(
        params.sessionKey,
        "their turn failed before they were saved",
      );
    }
    throw error;
  }
}
