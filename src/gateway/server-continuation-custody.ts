import type { createSubsystemLogger } from "../logging/subsystem.js";
import { getAgentDatabaseStartupAdmission } from "../state/agent-database-startup.js";
import {
  admitContinuationCustodyRoot,
  type ContinuationCustodyAdmission,
} from "../state/continuation-custody-admission.js";
import { isContinuationEngineGated } from "../state/continuation-engine-gate.js";

export async function admitGatewayContinuationCustody(
  log: ReturnType<typeof createSubsystemLogger>,
): Promise<ContinuationCustodyAdmission | undefined> {
  if (isContinuationEngineGated()) {
    return undefined;
  }
  const startup = getAgentDatabaseStartupAdmission();
  const admission = await admitContinuationCustodyRoot({
    env: process.env,
    deferStore: (location) => startup?.isPreparingAgentDatabase(location) === true,
  });
  if (!admission) {
    log.debug("continuation custody not admitted: this process does not own the state root");
  } else if (!admission.published) {
    log.warn("continuation custody admission incomplete; hinted effects refuse until it loads");
  }
  return admission;
}
