/**
 * Who asked for a continue_work wake, as the ingress of the asking turn established it.
 *
 * A wake runs later, without the turn that asked for it, so its record says which of these it is:
 *   - ordinary: trusted ingress admitted the turn and no operator's access came with it. The wake
 *     runs with the agent's ordinary tools, without owner authority;
 *   - a person's: their access is checked again when the wake is due, and it is refused without it.
 * Anything else is unknown. Finding no authority is not proof of an ordinary turn, because a
 * sign-in that was revoked or closed leaves none behind either. An unknown wake never runs: it
 * ends with one notice (work-unmarked-refusal.ts). A producer that forgets to say who asked ends
 * there too, in its first test.
 */
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import {
  isSubagentOwnRun,
  isSubagentRunOrdinary,
} from "../../agents/subagents/registry/subagent-run-person.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import {
  isGatewayOwnInvocation,
  readOperatorToolRunAuthority,
} from "../../gateway/operator-invocation-authority.js";
import { captureOperatorToolGatewayContinuationContext } from "../../gateway/server-plugin-in-process-authority.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";
import { readElectingSubagentRun } from "./delegate-dispatch-grant.js";
import type { ContinueWorkRequest, WorkElector } from "./types.js";
import type { PendingContinuationWork } from "./work-flow-state.js";
import { readStartOnlySource } from "./work-operator-grant.js";

const log = createSubsystemLogger("continuation/work-elector");

/** What a request carries about who asked. */
export type WorkElection = Pick<ContinueWorkRequest, "operatorContinuation" | "elector">;

/**
 * What a continue_work call can tell about its own turn: the operator it runs for, or that a
 * person is behind it with no authority left. It never says ordinary; only the turn's ingress can.
 */
export async function captureWorkElection(sessionKey: string): Promise<WorkElection> {
  const captured = await captureOperatorToolGatewayContinuationContext({ sessionKey });
  if (captured?.operatorAuthority) {
    return { operatorContinuation: captured };
  }
  captured?.release();
  return isGatewayOwnInvocation() ? {} : { elector: { kind: "person" } };
}

/** The turn whose answer asks for a wake, as its run was admitted. */
export type AnsweringTurn = {
  agentId: string;
  elector: WorkElector | undefined;
};

/**
 * Completes a request with who its turn was for. A tool call captured its operator itself; an
 * answer is read after the run, outside its tools, so the run's own authority is used for it.
 */
export async function withWorkElector<T extends ContinueWorkRequest>(
  request: T,
  sessionKey: string,
  turn: AnsweringTurn,
): Promise<T> {
  if (turn.elector?.kind === "person" && turn.elector.startOnly) {
    // Whatever the call found around it, this turn had no rights to pass on.
    request.operatorContinuation?.release();
    return { ...request, operatorContinuation: undefined, elector: turn.elector };
  }
  if (request.operatorContinuation) {
    return request;
  }
  // The ingress outranks what the call found around it: a queued turn runs in its predecessor's scope.
  const elector = turn.elector ?? request.elector;
  const operatorAuthority = elector?.kind === "person" ? elector.authority : undefined;
  if (!operatorAuthority) {
    return { ...request, elector };
  }
  try {
    const { operatorContinuation } = await withGatewayToolCallerIdentity(
      { agentId: turn.agentId, sessionKey, operatorAuthority },
      () => captureWorkElection(sessionKey),
    );
    return { ...request, elector, ...(operatorContinuation ? { operatorContinuation } : {}) };
  } catch (error) {
    // A connection that closed meanwhile revokes nothing. The record keeps whose wake it is, and
    // the access is checked again when it is due.
    log.info(
      `[continuation:work-live-authority-gone] session=${sessionKey} the wake is decided from its saved record: ${formatErrorMessage(error)}`,
    );
    return { ...request, elector };
  }
}

/** Who an `agent` command's turn was for, as its ingress or its sub-agent record says. */
export async function readCommandElector(
  opts: {
    operatorAuthority?: AdmittedRunOperatorAuthority;
    requesterOrigin?: { operatorProfileId?: string | null };
    workElector?: WorkElector;
  },
  sessionKey: string,
  runId: string,
): Promise<WorkElector | undefined> {
  if (opts.operatorAuthority) {
    return { kind: "person", authority: opts.operatorAuthority };
  }
  if (opts.requesterOrigin?.operatorProfileId) {
    return { kind: "person" };
  }
  return (
    (isSubagentSessionKey(sessionKey)
      ? await readSubagentRunElector(sessionKey, runId)
      : undefined) ?? opts.workElector
  );
}

/** Who a sub-agent's own run is for, as its record says. Undefined when the run is not its own. */
export async function readSubagentRunElector(
  sessionKey: string,
  runId: string,
): Promise<WorkElector | undefined> {
  const run = await readElectingSubagentRun(sessionKey, runId);
  if (run?.childSessionKey !== sessionKey || !isSubagentOwnRun(run, runId)) {
    return undefined;
  }
  return isSubagentRunOrdinary(run)
    ? { kind: "ordinary" }
    : {
        kind: "person",
        ...(run.requesterOperatorSource ? { source: run.requesterOperatorSource } : {}),
      };
}

/** Who the turn of this wake is for, so a wake asked for in it stays in the same class. */
export function readWakeElector(work: PendingContinuationWork): WorkElector | undefined {
  const source = readStartOnlySource(work);
  if (source) {
    return { kind: "person", source, startOnly: true };
  }
  const authority: AdmittedRunOperatorAuthority | undefined = readOperatorToolRunAuthority();
  if (work.operatorAuthorityRequired || work.operatorGrant !== undefined) {
    return { kind: "person", ...(authority ? { authority } : {}) };
  }
  return work.ordinary ? { kind: "ordinary" } : undefined;
}
