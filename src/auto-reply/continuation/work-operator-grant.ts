/**
 * What a continue_work wake elected by a person keeps for a Gateway restart (RFC §5.4.2).
 *
 * The grant is a record of who asked, for which wake of which session, and with which scopes. It is
 * not authority: the live handle dies with its Gateway, and the next Gateway decides afresh from
 * this record and its current policy whether the wake may run. The recorded scopes are a ceiling.
 *
 * It differs from a delegate's dispatch grant on purpose. A delegate without a grant dispatches as
 * before; a person's wake without one is refused. The delegate grant binds a session and an expiry
 * and covers only Gateway connections; this one binds the requester, the session and the record,
 * and covers every source the recovery owner can decide again, channel command owners included.
 */
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { z } from "zod";
import { gatewayOperatorAccessError } from "../../../packages/gateway-protocol/src/connect-error-details.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/users.js";
import {
  assertAdmittedRunOperatorAuthority,
  createAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import { decideTurnGrant } from "../../gateway/operator-admission.js";
import { OperatorRefusalError } from "../../gateway/operator-refusal.js";
import {
  decodeQueuedOperatorRecoverySource,
  type QueuedOperatorRecoverySource,
} from "../../gateway/operator-run-recovery-source.codec.js";
import { captureOrdinaryOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.js";
import { restoreGatewayOperatorWake } from "../../gateway/operator-run-recovery.js";
import {
  GatewayOperatorAccessDeniedError,
  isOperatorAuthorityUnavailable,
} from "../../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../../infra/restart-recovery-errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  getInProcessGatewayRequestContext,
  getPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { intersectOperatorScopes, roleScopesAllow } from "../../shared/operator-scope-compat.js";
import { runInRestoredOperatorScope } from "./continuation-operator-scope.js";
import type { ContinueWorkRequest, WorkElector } from "./types.js";
import type { PendingContinuationWork } from "./work-flow-state.js";

const log = createSubsystemLogger("continuation/work-dispatch");

const boundedString = z.string().min(1).max(4096);
const grantSchema = z.strictObject({
  version: z.literal(1),
  recordId: boundedString,
  ownerSessionKey: boundedString,
  requester: z.strictObject({
    profileId: boundedString,
    /** A channel command owner has no profile of their own; the sender is who they are. */
    sender: z
      .strictObject({
        channelId: boundedString,
        accountId: boundedString,
        senderId: boundedString,
      })
      .optional(),
  }),
  scopes: z.array(boundedString).max(64),
  source: z.unknown(),
  /**
   * The requester's access only lets the wake start; it then runs as ordinary work. A build that
   * doesn't know this field can't read the grant, and refuses the wake.
   */
  startOnly: z.literal(true).optional(),
});
type WorkOperatorGrant = z.infer<typeof grantSchema>;

/** The saved grant does not authorize this wake, and asking again cannot change that. */
class WorkOperatorGrantRefusedError extends Error {}

function requesterOf(
  source: Exclude<QueuedOperatorRecoverySource, { kind: "unavailable" }>,
): WorkOperatorGrant["requester"] {
  return source.kind === "channel-owner"
    ? { profileId: GATEWAY_OWNER_PROFILE_ID, sender: { ...source.sender } }
    : { profileId: source.snapshot.profileId };
}

/** Who a saved source belongs to; nobody when it can't be checked again. */
export function savedRequesterKey(
  source: QueuedOperatorRecoverySource | undefined,
): string | undefined {
  return source && source.kind !== "unavailable" ? JSON.stringify(requesterOf(source)) : undefined;
}

function isSameRequester(
  left: WorkOperatorGrant["requester"],
  right: WorkOperatorGrant["requester"],
): boolean {
  return (
    left.profileId === right.profileId &&
    left.sender?.channelId === right.sender?.channelId &&
    left.sender?.accountId === right.sender?.accountId &&
    left.sender?.senderId === right.sender?.senderId
  );
}

/**
 * The grant a new wake is saved with, or nothing when its requester cannot be decided again later.
 * Such a wake still runs while this Gateway lives; after a restart it is refused.
 */
export function captureWorkOperatorGrant(params: {
  recordId: string;
  sessionKey: string;
  custody: ContinueWorkRequest["operatorContinuation"];
  elector: WorkElector | undefined;
}): WorkOperatorGrant | undefined {
  const { custody, recordId, sessionKey } = params;
  const person = params.elector?.kind === "person" ? params.elector : undefined;
  const authority: unknown = custody?.operatorAuthority ?? person?.authority;
  if (!authority) {
    const saved = person?.source;
    return saved && saved.kind !== "unavailable"
      ? {
          version: 1,
          recordId,
          ownerSessionKey: sessionKey,
          requester: requesterOf(saved),
          scopes: saved.kind === "channel-owner" ? ["operator.admin"] : [...saved.snapshot.scopes],
          source: saved,
          ...(person.startOnly ? { startOnly: true as const } : {}),
        }
      : undefined;
  }
  // Without live custody the run's own authority is the ceiling.
  const heldScopes = custody?.operatorAuthority ? custody.scopes : person?.authority?.scopes;
  if (!heldScopes) {
    return undefined;
  }
  assertAdmittedRunOperatorAuthority(authority);
  const source = captureOrdinaryOperatorRecoverySource(authority);
  const unavailable =
    !source || source.kind === "unavailable"
      ? (source?.reason ?? "no-source")
      : // The owner's sender says nothing of a narrower role or model policy, so it can't stand in.
        source.kind === "channel-owner" && (authority.modelPolicy || authority.rolePolicy)
        ? "channel-owner-policy"
        : undefined;
  if (!source || source.kind === "unavailable" || unavailable) {
    log.info(
      `[continuation:work-grant-unavailable] session=${sessionKey} flowId=${recordId} reason=${unavailable} the wake will not survive a restart`,
    );
    return undefined;
  }
  return {
    version: 1,
    recordId,
    ownerSessionKey: sessionKey,
    requester: requesterOf(source),
    scopes: intersectOperatorScopes(authority.scopes, heldScopes),
    source,
  };
}

/** Decodes the grant and checks that it is this wake's own. */
function readBoundGrant(work: PendingContinuationWork) {
  const parsed = grantSchema.safeParse(work.operatorGrant);
  if (!parsed.success) {
    throw new WorkOperatorGrantRefusedError("the saved grant is unreadable");
  }
  const grant = parsed.data;
  if (grant.ownerSessionKey !== work.sessionKey) {
    throw new WorkOperatorGrantRefusedError("the saved grant belongs to another session");
  }
  if (grant.recordId !== work.flowId) {
    throw new WorkOperatorGrantRefusedError("the saved grant belongs to another wake");
  }
  let source: QueuedOperatorRecoverySource;
  try {
    source = decodeQueuedOperatorRecoverySource(grant.source);
  } catch (cause) {
    throw new WorkOperatorGrantRefusedError("the saved grant is unreadable", { cause });
  }
  if (source.kind === "unavailable" || !isSameRequester(requesterOf(source), grant.requester)) {
    throw new WorkOperatorGrantRefusedError("the saved grant belongs to another requester");
  }
  return { grant, source };
}

/** Who a wake that only needs their access is tied to, for what its turn asks for next. */
export function readStartOnlySource(
  work: PendingContinuationWork,
): QueuedOperatorRecoverySource | undefined {
  const parsed = grantSchema.safeParse(work.operatorGrant);
  return parsed.success && parsed.data.startOnly
    ? decodeQueuedOperatorRecoverySource(parsed.data.source)
    : undefined;
}

type RestoredWorkOperator = {
  run: <T>(run: () => Promise<T>) => Promise<T>;
  release: () => void;
};

/**
 * What the current Gateway says to a saved grant. `unavailable` means it cannot say yet, which is
 * not a refusal; `failed` is an error nobody expected, so the caller bounds its retries.
 */
export type WorkOperatorDecision =
  | ({ kind: "admitted" } & RestoredWorkOperator)
  | { kind: "refused"; error: unknown }
  | { kind: "unavailable"; error?: unknown }
  | { kind: "failed"; error: unknown };

export async function decideWorkOperatorGrant(
  work: PendingContinuationWork,
): Promise<WorkOperatorDecision> {
  let instanceChanged = false;
  try {
    const { grant, source } = readBoundGrant(work);
    const resolveGatewayContext = getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext;
    const context = getInProcessGatewayRequestContext(resolveGatewayContext);
    if (!resolveGatewayContext || !context) {
      return { kind: "unavailable" };
    }
    const restored = await restoreGatewayOperatorWake({
      source,
      // The wake runs as the session's agent; a role that no longer admits it is refused.
      agentId: parseAgentSessionKey(work.sessionKey)?.agentId,
      context,
      assertCurrent: () => {
        if (resolveGatewayContext() !== context) {
          instanceChanged = true;
          throw new Error("the Gateway instance changed");
        }
      },
    });
    try {
      const authority = narrowToGrant(restored.authority, grant);
      return {
        kind: "admitted",
        run: (run) =>
          grant.startOnly
            ? run()
            : runInRestoredOperatorScope({ authority, context, resolveGatewayContext }, run),
        release: restored.release,
      };
    } catch (error) {
      restored.release();
      throw error;
    }
  } catch (error) {
    if (error instanceof WorkOperatorGrantRefusedError) {
      return { kind: "refused", error };
    }
    if (instanceChanged || cannotAnswerYet(error)) {
      return { kind: "unavailable", error };
    }
    return {
      kind:
        error instanceof OperatorRefusalError || error instanceof GatewayOperatorAccessDeniedError
          ? "refused"
          : "failed",
      error,
    };
  }
}

/** The Gateway's access policy is loading, reloading or out of reach: no answer, so no refusal. */
function cannotAnswerYet(error: unknown): boolean {
  return (
    isOperatorAuthorityUnavailable(error) ||
    collectNestedErrorCandidates(error).some(
      (candidate) =>
        (candidate instanceof GatewayDispatchUnavailableError && candidate.retryable) ||
        (candidate instanceof GatewayOperatorAccessDeniedError &&
          gatewayOperatorAccessError(candidate.accessCause).retryable),
    )
  );
}

/** Never more than the electing turn had, and nothing at all once current access covers less. */
function narrowToGrant(
  restored: AdmittedRunOperatorAuthority,
  grant: WorkOperatorGrant,
): AdmittedRunOperatorAuthority {
  if (restored.profileId !== grant.requester.profileId) {
    throw new WorkOperatorGrantRefusedError("the saved grant belongs to another requester");
  }
  if (
    !roleScopesAllow({
      role: "operator",
      requestedScopes: grant.scopes,
      allowedScopes: restored.scopes,
    })
  ) {
    throw new WorkOperatorGrantRefusedError("its operator scopes narrowed below the grant");
  }
  const scopes = intersectOperatorScopes(restored.scopes, grant.scopes);
  return createAdmittedRunOperatorAuthority({
    ...restored,
    scopes,
    grant: decideTurnGrant(scopes),
  });
}
