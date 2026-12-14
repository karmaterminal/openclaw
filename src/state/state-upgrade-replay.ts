// Settlement only for paired rollback manifests and fenced refusal of historical copy-and-swap plans.
// New upgrades never create a work tree or a plan.
import fs from "node:fs";
import path from "node:path";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import {
  hasPendingNonTrialPairRollback,
  restoreNonTrialPairRollback,
} from "./state-upgrade-pair-rollback.js";
import { UPGRADE_WORK_PREFIX } from "./state-upgrade-receipts.js";

type UpgradeOp = {
  live: string;
  next?: string;
  kind: "replace" | "add" | "remove";
};

type UpgradePlan = { appVersion: string; ops: UpgradeOp[] };

const MANUAL_OFFLINE_RECOVERY_DOC =
  "docs/cli/doctor/sqlite-maintenance.md#ambiguous-paired-upgrade-recovery";

function readPlan(workDir: string): UpgradePlan | undefined {
  try {
    // SAFETY: shipped writePlan is the writer of this historical file format.
    return JSON.parse(fs.readFileSync(path.join(workDir, "plan.json"), "utf8")) as UpgradePlan;
  } catch {
    return undefined;
  }
}

/** Finish prior durable intent before config guards or SQL-based owner inspection. */
export async function replayInterruptedStateUpgrade(
  env: NodeJS.ProcessEnv,
  stateDir: string,
  log: { info: (message: string) => void },
): Promise<void> {
  if (!fs.existsSync(stateDir)) {
    return;
  }
  const hasPairRollback = hasPendingNonTrialPairRollback(stateDir);
  const workDirs = fs
    .readdirSync(stateDir)
    .filter((entry) => entry.startsWith(UPGRADE_WORK_PREFIX))
    .map((entry) => path.join(stateDir, entry));
  const plans = workDirs
    .map((dir) => ({ dir, plan: readPlan(dir) }))
    .filter((item): item is { dir: string; plan: UpgradePlan } => item.plan !== undefined);
  if (!hasPairRollback && plans.length === 0) {
    return;
  }
  if (!hasPairRollback && plans.length > 0) {
    const described = plans
      .map(({ dir, plan }) => `${dir} (appVersion=${plan.appVersion})`)
      .join(", ");
    throw new Error(
      `HOLD: Historical interrupted copy-and-swap state upgrade plan(s) found (${described}). In-product live database replacement is disabled for this pilot; activation stays stopped with all cached handles untouched and all plan/recovery files preserved. Stop and inhibit relaunch of ALL state-directory users and follow ${MANUAL_OFFLINE_RECOVERY_DOC}.`,
    );
  }
  // The old physical/config-only owner does not inspect a tree whose WAL may
  // already be retired. Ordinary maintenance may inspect SQL only after settlement.
  const lock = await acquireGatewayLock({ env, databaseAccess: "none", allowInTests: true });
  try {
    await lock?.run(async () => {
      if (hasPairRollback) {
        lock.assertCurrent();
        // Check/settle paired rollback BEFORE closing any unrelated cached handles so a
        // refused HOLD leaves all unrelated handles open and usable.
        await restoreNonTrialPairRollback(stateDir, log);
      }
      if (plans.length > 0) {
        const described = plans
          .map(({ dir, plan }) => `${dir} (appVersion=${plan.appVersion})`)
          .join(", ");
        throw new Error(
          `HOLD: Historical interrupted copy-and-swap state upgrade plan(s) found (${described}). In-product live database replacement is disabled for this pilot; activation stays stopped with all cached handles untouched and all plan/recovery files preserved. Stop and inhibit relaunch of ALL state-directory users and follow ${MANUAL_OFFLINE_RECOVERY_DOC}.`,
        );
      }
    });
  } finally {
    await lock?.release();
  }
}
