// A wake whose record says neither "ordinary" nor "a person's" was saved by a build that did not
// say who asked, or by a producer that forgot to. Running it would take a lost person's wake for an
// ordinary one, so it ends here, with one notice, before it can start a turn or join a running one.
// There is no way to release it: whoever still needs the work asks again, under today's ingress.
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { listContinuationRecords } from "./custody/custody-store.js";
import { decodeWorkState, workToRuntime, type PendingContinuationWork } from "./work-flow-state.js";
import { refuseUnmarkedWork } from "./work-store.js";
import { deliverPendingTerminalNoticeWithRetry } from "./work-terminal-notice.js";

const log = createSubsystemLogger("continuation/work-authority");

/** Whether nothing on the record says who asked for the wake. */
function isUnmarkedWork(work: PendingContinuationWork): boolean {
  return !work.ordinary && !work.operatorAuthorityRequired && work.operatorGrant === undefined;
}

/** Ends each unmarked wake with its notice and returns the rest. */
export async function refuseUnmarkedContinuationWork(
  works: readonly PendingContinuationWork[],
): Promise<{ kept: PendingContinuationWork[]; refused: number }> {
  const kept: PendingContinuationWork[] = [];
  let refused = 0;
  for (const work of works) {
    if (!isUnmarkedWork(work)) {
      kept.push(work);
      continue;
    }
    // A lost write means another owner moved the record, so it is not driven here either.
    if (!(await refuseUnmarkedWork(work))) {
      continue;
    }
    refused += 1;
    log.warn(
      `[continuation:work-origin-unknown] flowId=${work.flowId ?? "none"} session=${work.sessionKey} the record does not say who asked; not run`,
    );
    await deliverPendingTerminalNoticeWithRetry(work);
  }
  return { kept, refused };
}

/**
 * At boot every waiting unmarked wake ends at once, due or not, so a session learns of it while the
 * work is still fresh. A started turn is left to recovery, which reports it as interrupted.
 */
export async function refuseUnmarkedContinuationWorkAtReplay(): Promise<void> {
  const waiting = (
    await listContinuationRecords({ kinds: ["work"], statuses: ["queued", "running"] })
  ).flatMap((record) => {
    const state = record.cancelRequestedAt === undefined ? decodeWorkState(record) : undefined;
    return state && !state.succeeded && !state.turnStart
      ? [workToRuntime(record, state, record.status === "running" ? "running" : "queued")]
      : [];
  });
  await refuseUnmarkedContinuationWork(waiting);
}
