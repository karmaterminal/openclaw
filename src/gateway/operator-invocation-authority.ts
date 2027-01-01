import {
  assertAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import {
  composePreparedOnlySessionSource,
  composeSessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import { readScheduledRequesterCeiling } from "../cron/execution-context-registry.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { AsyncContext } from "../shared/async-context.js";
import { resolveGatewayOperatorRoleActor } from "./operator-role-policy.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { readOperatorToolGatewayAuthority } from "./operator-tool-gateway-authority.js";
import type { GatewayClient } from "./server-methods/types.js";
import type { OperatorToolGatewayAuthority } from "./server-plugin-in-process-dispatch.types.js";

function hasOperatorToolSource(authority: OperatorToolGatewayAuthority | undefined): boolean {
  return Boolean(
    authority?.operatorRunAuthority ||
    authority?.operatorRoleActor?.kind === "operator" ||
    (!authority?.operatorRoleActor && authority?.authenticatedUserProfile),
  );
}

export function hasOperatorToolGatewayAuthority(): boolean {
  const admitted = getGatewayToolCallerIdentity()?.operatorAuthority;
  const direct = readOperatorToolGatewayAuthority();
  direct?.signal.throwIfAborted();
  direct?.assertCurrent?.();
  const scope = getPluginRuntimeGatewayRequestScope();
  const scopedOperator = Boolean(
    scope?.client?.authenticatedUserProfile ||
    scope?.client?.internal?.operatorRoleActor?.kind === "operator",
  );
  if (scopedOperator) {
    scope?.signal?.throwIfAborted();
  }
  return Boolean(admitted || hasOperatorToolSource(direct) || scopedOperator);
}

/**
 * Whether this invocation is provably the Gateway's own work, with no person signed in behind it.
 * No authority is not that proof: a revoked or closed sign-in yields none either. Only the Gateway
 * makes synthetic clients, and it copies a person's facts onto the ones it derives from theirs, so
 * a synthetic client with none of them is its own. Any other client is somebody's connection.
 */
export function isGatewayOwnInvocation(): boolean {
  const caller = getGatewayToolCallerIdentity();
  const direct = readOperatorToolGatewayAuthority();
  if (
    caller?.operatorAuthority ||
    caller?.requesterOrigin?.operatorProfileId ||
    // A job scheduled for a person runs with no client; what they may do is known by its run.
    readScheduledRequesterCeiling(caller) ||
    direct?.authenticatedUserProfile ||
    hasOperatorToolSource(direct)
  ) {
    return false;
  }
  const client = getPluginRuntimeGatewayRequestScope()?.client;
  return !client || isGatewayOwnClient(client);
}

/** Whether the Gateway made this client for its own work, with no person's facts copied onto it. */
export function isGatewayOwnClient(client: GatewayClient): boolean {
  const { internal } = client;
  return (
    internal?.syntheticClient === true &&
    internal.operatorRoleActor?.kind !== "operator" &&
    internal.authenticatedOperator !== true &&
    !internal.operatorRunAuthority &&
    !internal.operatorAccessAuthority &&
    !internal.openclawIdPrincipal &&
    !internal.remoteIngressPrincipal &&
    !internal.scheduledRequesterCeiling &&
    !client.authenticatedUserProfile &&
    !client.authenticatedUserId
  );
}

type DelegateStart = {
  requesterSessionKey: string;
  /** A person was behind the election, even though the start itself carries no authority. */
  electedForPerson: boolean;
};
const delegateStart = new AsyncContext<DelegateStart>(Symbol.for("openclaw.delegateStart"));

/**
 * Start a saved delegate, telling its launch whether a person elected it. The scope cannot: it is
 * whatever armed the timer, and holds no client for a person whose authority is not restored.
 */
export function runDelegateStart<T>(start: DelegateStart, run: () => T): T {
  return delegateStart.run(start, run);
}

/** Named by session, so work this start leaves behind says nothing about another session's. */
export function readDelegateStart(requesterSessionKey: string): DelegateStart | undefined {
  const start = delegateStart.getStore();
  return start?.requesterSessionKey === requesterSessionKey ? start : undefined;
}

export function readOperatorToolRunAuthority(): AdmittedRunOperatorAuthority | undefined {
  return (
    getGatewayToolCallerIdentity()?.operatorAuthority ??
    readOperatorToolGatewayAuthority()?.operatorRunAuthority ??
    getPluginRuntimeGatewayRequestScope()?.client?.internal?.operatorRunAuthority
  );
}

export type CapturedGatewayOperatorAuthority = {
  authority?: AdmittedRunOperatorAuthority;
  assertInvocationCurrent?: () => void;
  release?: () => void;
};

export async function captureAmbientGatewayOperatorAuthority(params: {
  missingBindingError: () => Error;
  retainInherited?: true;
}): Promise<CapturedGatewayOperatorAuthority> {
  const ambientScope = getPluginRuntimeGatewayRequestScope();
  const scope = ambientScope ? { ...ambientScope } : undefined;
  const inheritedOperator = readOperatorToolRunAuthority();
  const context = scope?.context ?? scope?.resolveGatewayContext?.();
  const direct = readOperatorToolGatewayAuthority();
  const assertCallerCurrent = composePreparedOnlySessionSource(getGatewayToolCallerIdentity());
  const assertInvocationCurrent =
    inheritedOperator || !scope?.client || !context
      ? composeSessionSourceAssertion(
          [assertCallerCurrent, direct?.assertCurrent],
          (assertSources) => {
            assertSources();
            direct?.signal.throwIfAborted();
            scope?.signal?.throwIfAborted();
          },
        )
      : assertCallerCurrent;
  if (inheritedOperator) {
    if (params.retainInherited) {
      assertAdmittedRunOperatorAuthority(inheritedOperator);
    }
    return {
      authority: inheritedOperator,
      assertInvocationCurrent,
      release: params.retainInherited ? inheritedOperator.retain?.() : undefined,
    };
  }
  if (
    (!scope?.client || !context) &&
    (resolveGatewayOperatorRoleActor(scope?.client)?.kind === "operator" ||
      hasOperatorToolSource(direct))
  ) {
    throw params.missingBindingError();
  }
  const capturedOperator =
    scope?.client && context
      ? await prepareGatewayOperatorRunAuthority({
          client: scope.client,
          context,
          hasCurrentClientAuthority: scope.hasCurrentClientAuthority,
          invocationAuthority: {
            assertCurrent: () => scope.signal?.throwIfAborted(),
            signal: scope.signal,
          },
        })
      : undefined;
  try {
    assertInvocationCurrent?.();
    scope?.signal?.throwIfAborted();
    if (scope?.resolveGatewayContext && scope.resolveGatewayContext() !== context) {
      throw new Error("Gateway request context changed. Start a new request.");
    }
    return { ...capturedOperator, assertInvocationCurrent };
  } catch (error) {
    capturedOperator?.release();
    throw error;
  }
}
