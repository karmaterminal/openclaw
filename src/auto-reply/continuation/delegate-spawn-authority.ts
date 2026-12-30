import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import {
  SpawnSubagentAdmissionCancelledError,
  type SpawnSubagentAdmissionAuthority,
} from "../../agents/subagents/spawn/subagent-spawn-contract.js";
import { getRuntimeConfig } from "../../config/config.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  getAgentEventLifecycleGeneration,
  isAgentEventLifecycleGenerationCurrent,
} from "../../infra/agent-events.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { registerContinuationDispatchClaim } from "./continuation-dispatch-claims.js";
import {
  holdContinuationSession,
  readContinuationSession,
  type ContinuationSessionHold,
} from "./continuation-session.js";
import {
  checkPendingDelegateClaimInProjection,
  type DelegateSpawnFenceController,
} from "./delegate-store.js";

type DelegateClaim = {
  flowId?: string;
  expectedRevision?: number;
  task: string;
};

type ContinuationOwnerSession = {
  agentId: string;
  load: () => Promise<SessionEntry | undefined>;
  hold: () => Promise<ContinuationSessionHold>;
};

/** Callers that already hold the run's prepared config pass it; others read the published one. */
export function createContinuationOwnerSessionLoader(
  ownerSessionKey: string,
  expectedAgentId?: string,
  cfg: OpenClawConfig = getRuntimeConfig(),
): ContinuationOwnerSession {
  // An agent-scoped key names its own owner; a recorded agent id only owns a
  // legacy (unscoped) key, as upstream's announce reads do (#166845).
  const agentId = resolveSessionAgentId({
    sessionKey: ownerSessionKey,
    config: cfg,
    agentId: parseAgentSessionKey(ownerSessionKey) ? undefined : expectedAgentId,
  });
  const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId });
  const scope = { agentId, storePath, sessionKey: ownerSessionKey };
  return {
    agentId,
    load: async () => await readContinuationSession(scope),
    hold: async () => await holdContinuationSession(scope),
  };
}

/**
 * The claim is registered before the owner is read, so a reset or stop during that read aborts it;
 * from then on every check is synchronous against the held owner.
 */
export async function registerContinuationDelegateDispatchClaim(params: {
  controller: DelegateSpawnFenceController;
  delegate: DelegateClaim;
  ownerSession: Pick<ContinuationOwnerSession, "agentId" | "hold">;
  ownerSessionKey: string;
}): Promise<{
  authority: SpawnSubagentAdmissionAuthority;
  owner: SessionEntry;
  ownerAgentId: string;
  /** Synchronous: throws once the owner's session id or lifecycle revision moved. */
  assertOwnerCurrent: () => void;
  release: () => void;
}> {
  const { controller, delegate, ownerSession, ownerSessionKey } = params;
  const { flowId, expectedRevision } = delegate;
  if ((flowId === undefined) !== (expectedRevision === undefined)) {
    throw new SpawnSubagentAdmissionCancelledError(
      "Continuation delegate source metadata is incomplete.",
    );
  }
  const lifecycleGeneration = getAgentEventLifecycleGeneration();
  const activeClaim = registerContinuationDispatchClaim({
    sessionKey: ownerSessionKey,
    flowId,
  });
  let held: ContinuationSessionHold;
  try {
    held = await ownerSession.hold();
  } catch (error) {
    activeClaim.release();
    throw error;
  }
  const owner = held.entry;
  if (!owner) {
    held.release();
    activeClaim.release();
    throw new SpawnSubagentAdmissionCancelledError(
      "Continuation delegate source session owner is unavailable.",
    );
  }
  const assertOwnerCurrent = (): void => {
    if (!held.isCurrent()) {
      throw new SpawnSubagentAdmissionCancelledError(
        "Continuation delegate source session lifecycle changed.",
      );
    }
  };
  const assertCurrent = (_boundary?: string, source: DelegateClaim | null = delegate): void => {
    if (
      activeClaim.controller.signal.aborted ||
      !activeClaim.isActive() ||
      !isAgentEventLifecycleGenerationCurrent(lifecycleGeneration)
    ) {
      throw new SpawnSubagentAdmissionCancelledError("Continuation delegate admission closed.");
    }
    if (flowId !== undefined && source) {
      // Spawn-owner boundaries are synchronous, so they read the custody
      // projection; the authoritative read ran just before the spawn call.
      const fence = checkPendingDelegateClaimInProjection(source, controller, ownerSessionKey);
      if (!fence.allowed) {
        throw new SpawnSubagentAdmissionCancelledError(fence.summary);
      }
    }
    assertOwnerCurrent();
  };
  return {
    authority: {
      signal: activeClaim.controller.signal,
      source: {
        ownerSessionKey,
        ...(flowId !== undefined ? { flowId, expectedRevision } : {}),
      },
      assertCurrent,
    },
    owner,
    ownerAgentId: ownerSession.agentId,
    assertOwnerCurrent,
    release: () => {
      held.release();
      activeClaim.release();
    },
  };
}
