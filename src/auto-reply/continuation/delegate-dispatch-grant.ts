/**
 * The bounded operator grant a continuation delegate dispatches under (#1271).
 *
 * A delegate elected by a Gateway operator connection (k6, CLI `agent`, webchat) used to
 * dispatch under whatever request scope armed its timer: the electing connection, which an
 * ordinary disconnect closes, or none after a restart. Election now captures that operator's
 * durable source (principal and scope ceiling) with the record; dispatch restores it through
 * the shared operator-recovery owner, which still fails closed on device revocation and a
 * changed profile, and refuses a source whose current scopes no longer cover the grant.
 *
 * Every new record says under what it was accepted, in the same stored value:
 *   - a Gateway operator's source: restored as above;
 *   - `ordinary`: provably no person was behind it, so it dispatches under the agent's policy;
 *     in a sub-agent's session only its own run or a person's message can prove that;
 *   - `owner-bound`: accepted on a person's authority that only this process can vouch for (a
 *     channel command owner, for one). It dispatches while that authority is held here, a command
 *     owner's only if they still are one, and is refused once it is gone; no part of it is saved. A person whose authority came back empty
 *     (revoked, closed, or never bound) is saved like this too, with nothing held.
 *   - `start-only`: accepted in the turn of a person who has access but gave the turn no authority:
 *     their channel only asserts who writes, or the turn answered so many messages that it dropped
 *     their sender. Their access is checked as above and decides only whether the delegate
 *     starts; it starts without it. A build that doesn't know this kind can't decode it: refused.
 * A delegate staged for after a compaction is no exception: its operator is checked again when it
 * is released. `operator-staged` rows are from builds that noted an operator without the source;
 * nothing can check those, so they are refused. No build writes them any more.
 * A record with no value predates the distinction. It is held, never guessed to be ordinary
 * (delegate-unmarked-hold.ts).
 *
 * A Gateway that cannot answer yet has not refused anything: the same delegate stays queued
 * and retries on the dispatch hedge, and the grant's expiry is what ends that wait. That holds
 * for a Gateway that is not there, one that was replaced meanwhile, and one that says to retry.
 */

import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { subagentRuns } from "../../agents/subagents/registry/subagent-registry-memory.js";
import { getSubagentRunsSnapshotForChildSession } from "../../agents/subagents/registry/subagent-registry-state.js";
import type { SubagentRunRecord } from "../../agents/subagents/registry/subagent-registry.types.js";
import {
  isSubagentOwnRun,
  isSubagentRunOrdinary,
} from "../../agents/subagents/registry/subagent-run-person.js";
import {
  captureAmbientGatewayOperatorAuthority,
  isGatewayOwnInvocation,
  runDelegateStart,
} from "../../gateway/operator-invocation-authority.js";
import { decodeQueuedOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.js";
import { restoreGatewayQueuedOperatorRecovery } from "../../gateway/operator-run-recovery.js";
import type { GatewayContextResolver } from "../../gateway/server-methods/types.js";
import { GatewayDispatchUnavailableError } from "../../infra/restart-recovery-errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  getGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { isPersonTurnRunning } from "../../sessions/person-turn.js";
import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";
import { roleScopesAllow } from "../../shared/operator-scope-compat.js";
import { runInRestoredOperatorScope } from "./continuation-operator-scope.js";
import {
  isLiveDelegateAuthorityHeld,
  readLiveDelegateOwner,
  type LiveDelegateAuthority,
} from "./delegate-live-authority.js";
import { POST_COMPACTION_DELEGATE_TTL_MS } from "./post-compaction-staleness.js";
import { readTurnStartCondition } from "./turn-start-condition.js";
import type { ContinuationDelegateDispatchGrant, TurnStartCondition } from "./types.js";
import { savedRequesterKey } from "./work-operator-grant.js";

const log = createSubsystemLogger("continuation/delegate-dispatch");

/**
 * A grant outlives its delegate's due time by this much: room for hedge retries, busy
 * re-arms and a Gateway restart, but an operator's hour-old authorization never fires.
 */
const CONTINUATION_DELEGATE_GRANT_SLACK_MS = 60 * 60 * 1000;

export const DELEGATE_GRANT_RESTORE_RETRY_PHASE = "Waiting for the Gateway to restore its grant";

/** How a record says it was accepted; `unmarked` is a record from before the distinction. */
export type DelegateDispatchBasis =
  | "unmarked"
  | "ordinary"
  | "owner-bound"
  | "operator-staged"
  | "operator";

const START_ONLY = "start-only";
const MARKED_BASES = new Set<unknown>(["ordinary", "owner-bound", "operator-staged"]);

export function readDelegateDispatchBasis(
  grant: ContinuationDelegateDispatchGrant | undefined,
): DelegateDispatchBasis {
  if (!grant) {
    return "unmarked";
  }
  const { source } = grant;
  const kind = isRecord(source) ? source.kind : undefined;
  // SAFETY: the set holds only marked bases; any other source is the restore owner's to decode.
  return MARKED_BASES.has(kind) ? (kind as DelegateDispatchBasis) : "operator";
}

/**
 * The access this delegate was requested under is gone or can't be confirmed, so it never starts.
 * `grantReason` is for its record; the notice says none of it.
 */
export class DelegateOwnerAuthorityUnavailableError extends Error {
  override name = "DelegateOwnerAuthorityUnavailableError";
  constructor(
    readonly grantReason?: string,
    cause?: unknown,
  ) {
    const detail = cause instanceof Error ? `: ${cause.message}` : "";
    super(
      grantReason
        ? `Continuation delegate ${grantReason}${detail}.`
        : "The authority this delegate was accepted under is no longer available.",
      { cause },
    );
  }
}

/** The grant's Gateway is briefly unavailable; only definitive authority loss refuses it. */
export function isRetryableDelegateGrantFailure(error: unknown): boolean {
  return error instanceof GatewayDispatchUnavailableError && error.retryable;
}

/** No answer about the grant either way, so the delegate waits for one. */
function gatewayNotReady(): Error {
  return new GatewayDispatchUnavailableError("a continuation delegate's grant", true);
}

export type CapturedDelegateDispatchGrant = {
  grant: ContinuationDelegateDispatchGrant;
  /** An owner-bound election's authority, for this process alone; the record's creator holds it. */
  live?: LiveDelegateAuthority;
};

/** The electing turn's sub-agent run, from memory or the store; none for any other session's. */
export async function readElectingSubagentRun(
  ownerSessionKey: string,
  originRunId: string | undefined,
): Promise<SubagentRunRecord | undefined> {
  const resident = originRunId ? subagentRuns.get(originRunId) : undefined;
  if (resident || !originRunId || !isSubagentSessionKey(ownerSessionKey)) {
    return resident;
  }
  const runs = await getSubagentRunsSnapshotForChildSession(subagentRuns, ownerSessionKey);
  return (
    runs.get(originRunId) ?? [...runs.values()].find((run) => isSubagentOwnRun(run, originRunId))
  );
}

/** A staged delegate has no due time; its grant lasts as long as the staged work itself. */
const grantExpiresAt = (params: { dueAt: number; controller: "pending" | "post-compaction" }) =>
  params.dueAt +
  (params.controller === "post-compaction"
    ? POST_COMPACTION_DELEGATE_TTL_MS
    : CONTINUATION_DELEGATE_GRANT_SLACK_MS);

/** Who a `start-only` source names; any other source is its restore owner's to decode. */
const readStartOnlyRequester = (source: unknown): unknown =>
  isRecord(source) && source.kind === START_ONLY ? source.requester : undefined;

/**
 * What the electing run lets this delegate start under. A run's admitted authority outlives its
 * request's connection, so callers outside a tool pass it explicitly.
 */
export async function captureContinuationDelegateDispatchGrant(params: {
  ownerSessionKey: string;
  dueAt: number;
  controller: "pending" | "post-compaction";
  electingOperatorAuthority?: AdmittedRunOperatorAuthority;
  /** The person the electing run was admitted for, whether or not their authority is still there. */
  electingOperatorProfileId?: string;
  /** Whether the electing turn is a person's own; asked of the running turn when absent. */
  electedInPersonTurn?: boolean;
  /** Whose access alone the delegate starts on; asked of the running turn when absent. */
  startCondition?: TurnStartCondition;
  /** The electing run; a finished child answers for its requester when no authority is live. */
  originRunId?: string;
}): Promise<CapturedDelegateDispatchGrant> {
  const mark = (kind: "ordinary" | "owner-bound"): ContinuationDelegateDispatchGrant => ({
    source: { kind },
    ownerSessionKey: params.ownerSessionKey,
    expiresAt: Number.MAX_SAFE_INTEGER,
  });
  const condition = params.startCondition ?? readTurnStartCondition(params.originRunId);
  // Without a source there is nobody to ask about: nothing is held, so the delegate is refused.
  const startOnly = (requester: TurnStartCondition["source"]): CapturedDelegateDispatchGrant => ({
    grant: savedRequesterKey(requester)
      ? {
          source: { kind: START_ONLY, requester },
          ownerSessionKey: params.ownerSessionKey,
          expiresAt: grantExpiresAt(params),
        }
      : mark("owner-bound"),
  });
  if (condition?.startOnly) {
    return startOnly(condition.source);
  }
  const explicit = params.electingOperatorAuthority;
  const ambient = explicit
    ? { authority: explicit, release: explicit.retain?.() }
    : await captureAmbientGatewayOperatorAuthority({
        missingBindingError: () =>
          new Error("Continuation delegate election requires the operator's Gateway binding."),
        retainInherited: true,
      });
  let held = false;
  try {
    const personTurn = params.electedInPersonTurn ?? isPersonTurnRunning(params.originRunId);
    // A person's message in a sub-agent's session is judged by its sender, as in any session, and
    // not by whoever launched the sub-agent.
    const run = personTurn
      ? undefined
      : await readElectingSubagentRun(params.ownerSessionKey, params.originRunId);
    const own =
      run?.childSessionKey === params.ownerSessionKey && isSubagentOwnRun(run, params.originRunId)
        ? run
        : undefined;
    // Any other later turn there (a timer, a wake, a relayed message, an unknown trigger) has no
    // grant to delegate with. What it runs on only says whose session it is.
    const ungranted =
      !personTurn && !own && (run !== undefined || isSubagentSessionKey(params.ownerSessionKey));
    const authority = ungranted ? undefined : ambient.authority;
    const source = authority
      ? captureQueuedOperatorRecoverySource(authority)
      : own?.requesterOperatorSource;
    if (
      !source &&
      !ungranted &&
      !params.electingOperatorProfileId &&
      isGatewayOwnInvocation() &&
      (!own || isSubagentRunOrdinary(own))
    ) {
      return condition ? startOnly(condition.source) : { grant: mark("ordinary") };
    }
    if (source?.kind === "gateway") {
      return {
        grant: {
          source,
          ownerSessionKey: params.ownerSessionKey,
          expiresAt: grantExpiresAt(params),
        },
      };
    }
    // Channel principals are bound to their channel turn, not to a Gateway connection, and a
    // source the recovery owner cannot retain cannot be checked again. Neither outlives this
    // process. A person with no authority left has nothing to hold: the election is saved, so its
    // session is told once when it comes due, and it never starts.
    log.info(
      `[continuation:delegate-owner-bound] session=${params.ownerSessionKey} dispatches only while its authority is held by this process`,
    );
    held = authority !== undefined;
    return {
      grant: mark("owner-bound"),
      ...(authority
        ? {
            live: {
              signal: authority.signal,
              ...(source?.kind === "channel-owner" ? { owner: source } : {}),
              ...(ambient.release ? { release: ambient.release } : {}),
            },
          }
        : {}),
    };
  } finally {
    if (!held) {
      ambient.release?.();
    }
  }
}

/**
 * Run a delegate's spawn under its grant. The restored source replaces the arming request's
 * scope: neither the electing connection nor whoever armed the timer authorizes the child.
 */
export async function runUnderContinuationDelegateDispatchGrant<T>(
  params: {
    grant: ContinuationDelegateDispatchGrant | undefined;
    /** The record an owner-bound election's live authority is held for. */
    recordId: string | undefined;
    ownerSessionKey: string;
    resolveGatewayContext?: GatewayContextResolver;
  },
  run: () => Promise<T>,
): Promise<T> {
  const { grant } = params;
  const basis = readDelegateDispatchBasis(grant);
  const isHeld = () => isLiveDelegateAuthorityHeld(params.recordId);
  const held = basis === "owner-bound" && isHeld();
  const heldOwner = held ? readLiveDelegateOwner(params.recordId) : undefined;
  const startWithoutAuthority = () =>
    runDelegateStart(
      {
        requesterSessionKey: params.ownerSessionKey,
        electedForPerson: basis !== "ordinary",
      },
      run,
    );
  if (basis === "ordinary" || (held && !heldOwner)) {
    return await startWithoutAuthority();
  }
  // Claims skip a record with no basis; one that got here anyway is refused like a lost owner.
  if (!grant || (basis === "owner-bound" && !held) || basis === "operator-staged") {
    throw new DelegateOwnerAuthorityUnavailableError();
  }
  // Whose access is checked, when it only decides the start.
  const requester = heldOwner ?? readStartOnlyRequester(grant.source);
  const source = requester ?? grant.source;
  // A person whose rights the delegate never had gave it no grant to name.
  const refusal = (reason: string, cause?: unknown) =>
    requester
      ? new DelegateOwnerAuthorityUnavailableError()
      : new DelegateOwnerAuthorityUnavailableError(`operator dispatch grant ${reason}`, cause);
  if (grant.ownerSessionKey !== params.ownerSessionKey) {
    throw refusal("belongs to another session");
  }
  if (Date.now() > grant.expiresAt) {
    throw refusal("expired");
  }
  // A timer keeps the scope it was armed in, whose Gateway may since have been replaced, and a
  // turn may be bound to none. The sub-agent registry knows this process's.
  const resolveGatewayContext = [
    getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
    params.resolveGatewayContext,
    getGatewayContextResolver(subagentRuns),
  ].find((resolve) => resolve?.());
  const context = resolveGatewayContext?.();
  if (!resolveGatewayContext || !context) {
    throw gatewayNotReady();
  }
  let restored: Awaited<ReturnType<typeof restoreGatewayQueuedOperatorRecovery>>;
  try {
    restored = await restoreGatewayQueuedOperatorRecovery({
      source,
      // The child starts under the owner session's agent; a role that no longer admits it refuses.
      agentId: parseAgentSessionKey(grant.ownerSessionKey)?.agentId,
      context,
      assertCurrent: () => {
        if (resolveGatewayContext() !== context) {
          throw gatewayNotReady();
        }
      },
    });
  } catch (error) {
    if (isRetryableDelegateGrantFailure(error)) {
      throw error;
    }
    throw refusal("was revoked", error);
  }
  try {
    const { authority } = restored;
    // A start narrows a restored source to its current scopes (#202513); the grant is the ceiling.
    const granted = decodeQueuedOperatorRecoverySource(source);
    if (
      granted.kind === "gateway" &&
      !roleScopesAllow({
        role: "operator",
        requestedScopes: granted.snapshot.scopes,
        allowedScopes: authority.scopes,
      })
    ) {
      throw refusal("was revoked", new Error("its operator scopes narrowed below the grant"));
    }
    if (requester) {
      if (held && !isHeld()) {
        throw refusal("was revoked");
      }
      // Their access let it start, and gives it nothing.
      return await startWithoutAuthority();
    }
    return await runInRestoredOperatorScope({ authority, context, resolveGatewayContext }, run);
  } finally {
    restored.release();
  }
}
