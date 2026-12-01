import { setTimeout as delay } from "node:timers/promises";
import { maintenanceByStore } from "./session-accessor.sqlite-maintenance-kick.js";

type MaintenanceOwner = typeof maintenanceByStore extends Map<string, infer Owner> ? Owner : never;

// A pass is still owed by this lifetime while it is queued or running, or while a quiet-window
// retry is armed. An age-deadline timer (no retry delay) is not owed work.
function owesMaintenance(owner: MaintenanceOwner): boolean {
  return owner.running || (owner.timer !== undefined && owner.retryDelayMs !== undefined);
}

/**
 * Waits until every automatic session-maintenance owner has finished the work this lifetime
 * owes it: a queued or running pass completes and an armed quiet-window retry runs. An
 * in-process restart fixture calls this before closing the state database, so no pass from
 * the previous lifetime fires in the next one.
 */
export async function settleSessionEntryMaintenanceForTest(timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const owners = [...maintenanceByStore.values()].filter(owesMaintenance);
    if (owners.length === 0) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error("Automatic session maintenance did not settle");
    }
    await Promise.allSettled(owners.flatMap((owner) => owner.active ?? []));
    await delay(25);
  }
}
