import { formatDurationHuman } from "../infra/format-time/format-duration.js";
import { countHeldDeliveries } from "../infra/outbound/held-deliveries.js";
import type { createSubsystemLogger } from "../logging/subsystem.js";

const LIST_COMMAND = "openclaw channels held-deliveries list";

/** One line per start, so a hold from an earlier start is not forgotten. */
export async function logHeldDeliveries(
  log: Pick<ReturnType<typeof createSubsystemLogger>, "warn">,
): Promise<void> {
  try {
    const { count, oldestQueuedAt } = await countHeldDeliveries();
    if (count > 0) {
      const age =
        oldestQueuedAt === undefined
          ? ""
          : `; oldest queued ${formatDurationHuman(Date.now() - oldestQueuedAt)} ago`;
      log.warn(
        `held deliveries: ${count}, not sent again automatically${age}. List them with: ${LIST_COMMAND}`,
      );
    }
  } catch {
    log.warn(`held deliveries could not be counted. Check with: ${LIST_COMMAND}`);
  }
}
