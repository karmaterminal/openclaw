import { captureOperatorToolGatewayContinuationContext } from "../../gateway/server-plugin-in-process-authority.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
// Continuation (karmaterminal): detached re-entries re-admit on the current plugin generation.
import { runOnCurrentPluginGeneration } from "./detached-generation.js";
import type { ContinueWorkRequest } from "./types.js";
import { executePendingContinuationWork } from "./work-dispatch-execution.js";
import type { PendingContinuationWork } from "./work-flow-state.js";
import { decideWorkOperatorGrant } from "./work-operator-grant.js";
import { captureContinuationWorkRecipientAuthority } from "./work-recipient-authority.js";
import { refuseOperatorWork, requeuePendingWork } from "./work-store.js";
import { deliverPendingTerminalNoticeWithRetry } from "./work-terminal-notice.js";

const log = createSubsystemLogger("continuation/work-dispatch");

type OperatorContinuation = NonNullable<ContinueWorkRequest["operatorContinuation"]>;
const retained = new Map<string, { sessionKey: string; custody: OperatorContinuation }>();

async function captureWorkOperatorContinuation(
  request: ContinueWorkRequest,
  sessionKey: string,
): Promise<OperatorContinuation | undefined> {
  if (request.operatorContinuation) {
    return request.operatorContinuation;
  }
  const preparation = captureOperatorToolGatewayContinuationContext({ sessionKey });
  const captured = preparation ? await preparation : undefined;
  if (captured?.operatorAuthority) {
    return captured;
  }
  captured?.release();
  return undefined;
}

/**
 * The authority an election carries to its wake: the session's recipient-authority epoch, then the
 * operator custody. A failed epoch capture elects nothing and releases the request's custody.
 */
export async function captureWorkElectionAuthority(
  request: ContinueWorkRequest,
  sessionKey: string,
): Promise<{
  recipientAuthority: NonNullable<PendingContinuationWork["recipientAuthority"]>;
  operatorContinuation: OperatorContinuation | undefined;
}> {
  let recipientAuthority: NonNullable<PendingContinuationWork["recipientAuthority"]>;
  try {
    recipientAuthority = await captureContinuationWorkRecipientAuthority(sessionKey);
  } catch (error) {
    request.operatorContinuation?.release();
    throw error;
  }
  return {
    recipientAuthority,
    operatorContinuation: await captureWorkOperatorContinuation(request, sessionKey),
  };
}

export function retainWorkOperatorContinuation(
  flowId: string,
  sessionKey: string,
  custody: OperatorContinuation | undefined,
): void {
  if (custody) {
    retained.set(flowId, { sessionKey, custody });
  }
}

export function releaseWorkOperatorContinuation(flowId: string | undefined): void {
  if (!flowId) {
    return;
  }
  const custody = retained.get(flowId)?.custody;
  retained.delete(flowId);
  custody?.release();
}

export function resetWorkOperatorContinuationsForTests(): void {
  for (const flowId of retained.keys()) {
    releaseWorkOperatorContinuation(flowId);
  }
}

/** End the wake unrun and tell its session once. */
async function refuseWork(work: PendingContinuationWork, detail: string): Promise<void> {
  if (await refuseOperatorWork(work, detail)) {
    await deliverPendingTerminalNoticeWithRetry(work);
  }
}

type WorkDirective = Awaited<ReturnType<typeof executePendingContinuationWork>>;

const GRANT_CHECK_RETRY_MS = 5_000;
const MAX_GRANT_CHECK_FAILURES = 8;

/**
 * The wake's live custody is gone, so this Gateway decides it afresh from the saved grant. Only a
 * decision ends the wake: a Gateway that cannot answer yet keeps the record for a retry.
 */
async function runUnderSavedGrant(
  work: PendingContinuationWork,
  busyRetryDelayMs: number,
  run: () => Promise<WorkDirective>,
): Promise<WorkDirective> {
  if (work.operatorGrant === undefined) {
    await refuseWork(work, "unavailable; wake refused.");
    return { kind: "failed" };
  }
  const decision = await decideWorkOperatorGrant(work);
  switch (decision.kind) {
    case "admitted":
      try {
        return await decision.run(() => runOnCurrentPluginGeneration(run));
      } finally {
        decision.release();
      }
    case "refused":
      await refuseWork(work, `revoked: ${formatErrorMessage(decision.error)}`);
      return { kind: "failed" };
    case "unavailable":
      log.info(
        `[continuation:work-grant-check-waiting] flowId=${work.flowId ?? "none"} session=${work.sessionKey}${decision.error === undefined ? "" : ` reason=${formatErrorMessage(decision.error)}`}`,
      );
      return await requeueUndecidedWork(work, {
        dueAt: Date.now() + busyRetryDelayMs,
        summary: "Waiting for the Gateway to check the wake's operator access",
        busySkipCount: (work.busySkipCount ?? 0) + 1,
      });
    case "failed": {
      const message = formatErrorMessage(decision.error);
      const retryCount = (work.retryCount ?? 0) + 1;
      log.warn(
        `[continuation:work-grant-check-failed] flowId=${work.flowId ?? "none"} session=${work.sessionKey} retry=${retryCount}/${MAX_GRANT_CHECK_FAILURES} error=${message}`,
      );
      if (retryCount > MAX_GRANT_CHECK_FAILURES) {
        await refuseWork(work, `unverified: ${message}`);
        return { kind: "failed" };
      }
      return await requeueUndecidedWork(work, {
        dueAt: Date.now() + GRANT_CHECK_RETRY_MS,
        summary: `The wake's operator access could not be checked: ${message}`,
        retryCount,
      });
    }
  }
  return decision satisfies never;
}

async function requeueUndecidedWork(
  work: PendingContinuationWork,
  retry: Parameters<typeof requeuePendingWork>[1],
): Promise<WorkDirective> {
  return (await requeuePendingWork(work, retry))
    ? { kind: "requeued", sessionKey: work.sessionKey, dueAt: retry.dueAt }
    : { kind: "unchanged" };
}

/** Refuse missing/revoked policy custody; never retry an operator wake as system work. */
async function runWithWorkOperatorContinuation(
  work: PendingContinuationWork,
  busyRetryDelayMs: number,
  run: () => Promise<WorkDirective>,
): Promise<WorkDirective> {
  const custody = work.flowId ? retained.get(work.flowId)?.custody : undefined;
  // A custody outlived by its Gateway revokes nothing: a saved grant asks the next one.
  const usable = custody && !(work.operatorGrant !== undefined && custody.hasGatewayEnded?.());
  if (!usable) {
    return work.operatorAuthorityRequired || work.operatorGrant !== undefined
      ? await runUnderSavedGrant(work, busyRetryDelayMs, run)
      : await run();
  }
  let started = false;
  try {
    // A wake starts a new turn. Operator authority stays fixed for the arming request (#201334),
    // so the wake admits the retained source against current policy once, for the session's agent,
    // as queued and returned starts do (#202513).
    return await custody.runWithRequester(
      () => {
        started = true;
        // Continuation (karmaterminal): the retained scope still carries the arming turn's registry.
        return runOnCurrentPluginGeneration(run);
      },
      parseAgentSessionKey(work.sessionKey)?.agentId,
      { queuedStart: true },
    );
  } catch (error) {
    if (!work.operatorAuthorityRequired) {
      throw error;
    }
    if (!started) {
      await refuseWork(work, `revoked: ${formatErrorMessage(error)}`);
      return { kind: "failed" };
    }
    // A product/provider failure inside a valid operator run is not a policy
    // revocation. Preserve the dispatcher's normal failure handling for it.
    try {
      custody.assertCurrent();
    } catch {
      await refuseWork(work, `revoked: ${formatErrorMessage(error)}`);
      return { kind: "failed" };
    }
    throw error;
  }
}

export async function executePendingWorkWithOperatorContinuation(
  work: PendingContinuationWork,
  policy: Parameters<typeof executePendingContinuationWork>[1],
  signal: AbortSignal,
): ReturnType<typeof executePendingContinuationWork> {
  return await runWithWorkOperatorContinuation(work, policy.busyRetryDelayMs, () =>
    executePendingContinuationWork(work, policy, signal),
  );
}
