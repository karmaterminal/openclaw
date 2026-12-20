import type { createSubsystemLogger } from "../logging/subsystem.js";
import { getAgentDatabaseStartupAdmission } from "../state/agent-database-startup.js";
import {
  admitContinuationCustodyRoot,
  type ContinuationCustodyAdmission,
} from "../state/continuation-custody-admission.js";

export async function admitGatewayContinuationCustody(
  log: ReturnType<typeof createSubsystemLogger>,
): Promise<ContinuationCustodyAdmission | undefined> {
  const startup = getAgentDatabaseStartupAdmission();
  const admission = await admitContinuationCustodyRoot({
    env: process.env,
    deferStore: (location) => startup?.isPreparingAgentDatabase(location) === true,
  });
  if (!admission) {
    log.debug("continuation custody not admitted: this process does not own the state root");
  } else if (!admission.published || admission.unloaded.length > 0) {
    log.warn(
      `continuation custody admission incomplete; turn-bearing checks refuse until it loads${
        admission.unloaded.length > 0 ? ` (unknown: ${admission.unloaded.join(", ")})` : ""
      }`,
    );
  }
  return admission;
}
