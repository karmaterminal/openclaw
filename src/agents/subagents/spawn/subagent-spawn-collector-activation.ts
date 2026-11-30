/** Hands an accepted collector subagent registration to the swarm scheduler for launch. */
import { getCanonicalGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { withGatewayToolOperatorContinuation } from "../../tools/gateway-caller-context.js";
import { activateSwarmRun } from "../swarm/swarm-scheduler.js";
import { createCollectorLaunchCallbacks } from "./subagent-spawn-collector.js";
import {
  settlePreparedContextEngine,
  type PreparedContextEngineSubagentSpawn,
} from "./subagent-spawn-context.js";

type CollectorLaunch = Parameters<typeof createCollectorLaunchCallbacks>[0];

export function activateSubagentCollectorSwarmRun(
  groupId: string,
  callbacks: CollectorLaunch,
): void {
  const { gatewayContextResolver } = callbacks;
  activateSwarmRun({
    groupId,
    runId: callbacks.childRunId,
    lifecycleOwner: gatewayContextResolver
      ? getCanonicalGatewayContextResolver(gatewayContextResolver)
      : undefined,
    ...createCollectorLaunchCallbacks(callbacks),
  });
}

/**
 * After a collector registration publishes, waits out its claims and hands it to the swarm
 * scheduler under the named requester's retained operator authority (d0dcc9dedd). Queued launch
 * requires BOTH live operator authority and live registration/continuation ownership; authority is
 * threaded here, not derived from chain state. The scheduler also settles registrations that have
 * lost launch authority. A group that is no longer current withdraws its reservation and settles
 * the prepared context engine instead.
 */
export async function activateCollectorAfterRegistration(params: {
  groupKey: string;
  registrationScope: CollectorLaunch["registrationScope"];
  reservation: { isCurrent(): boolean; withdraw(): unknown } | undefined;
  canRetireReservation: (() => boolean) | undefined;
  canCleanupCreatedSession: (() => boolean) | undefined;
  contextEnginePreparation: PreparedContextEngineSubagentSpawn | undefined;
  requesterOrigin: Parameters<typeof withGatewayToolOperatorContinuation>[0]["requesterOrigin"];
  launch: Omit<CollectorLaunch, "registrationScope">;
}): Promise<void> {
  const scope = params.registrationScope;
  for (let claim = scope?.waitForClaim(); claim; claim = scope?.waitForClaim()) {
    await claim;
  }
  const canLaunch = scope?.canLaunch() !== false;
  if (params.reservation?.isCurrent() !== false) {
    const selection = {
      operatorAuthority: params.launch.operatorAuthority,
      requesterOrigin: params.requesterOrigin,
    };
    withGatewayToolOperatorContinuation(selection, () =>
      activateSubagentCollectorSwarmRun(params.groupKey, {
        ...params.launch,
        registrationScope: scope,
      }),
    );
    return;
  }
  if (params.canRetireReservation?.() !== false) {
    params.reservation?.withdraw();
  }
  await settlePreparedContextEngine(
    params.contextEnginePreparation,
    !canLaunch && params.canCleanupCreatedSession?.() !== false,
  );
}
