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

type UpgradePlan = { appVersion?: string; ops?: UpgradeOp[] };

type HistoricalPlanInspection =
  | { kind: "readable"; dir: string; planPath: string; appVersion: string }
  | { kind: "unreadable"; dir: string; planPath: string; reason: string };

const MANUAL_OFFLINE_RECOVERY_DOC =
  "docs/cli/doctor/sqlite-maintenance.md#ambiguous-paired-upgrade-recovery";

function inspectHistoricalPlanWorkDir(workDir: string): HistoricalPlanInspection | undefined {
  const planPath = path.join(workDir, "plan.json");
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(planPath, { throwIfNoEntry: false });
  } catch (error) {
    return {
      kind: "unreadable",
      dir: workDir,
      planPath,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (!stat) {
    return undefined;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return {
      kind: "unreadable",
      dir: workDir,
      planPath,
      reason: "plan.json is present but not a regular file",
    };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(planPath, "utf8");
  } catch (error) {
    return {
      kind: "unreadable",
      dir: workDir,
      planPath,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    // SAFETY: shipped writePlan is the writer of this historical file format.
    const parsed = JSON.parse(raw) as UpgradePlan | null;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.ops)) {
      return {
        kind: "unreadable",
        dir: workDir,
        planPath,
        reason: "plan.json does not contain a valid ops array",
      };
    }
    return {
      kind: "readable",
      dir: workDir,
      planPath,
      appVersion: typeof parsed.appVersion === "string" ? parsed.appVersion : "unknown",
    };
  } catch (error) {
    return {
      kind: "unreadable",
      dir: workDir,
      planPath,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export function inspectPendingHistoricalUpgradePlanHold(stateDir: string): string | undefined {
  if (!fs.existsSync(stateDir)) {
    return undefined;
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(stateDir);
  } catch (error) {
    return `HOLD: Cannot inspect ${stateDir} for historical interrupted state upgrade plans (${error instanceof Error ? error.message : String(error)}). Activation stays stopped; see ${MANUAL_OFFLINE_RECOVERY_DOC}.`;
  }
  const findings: HistoricalPlanInspection[] = [];
  for (const entry of entries.toSorted()) {
    if (!entry.startsWith(UPGRADE_WORK_PREFIX)) {
      continue;
    }
    const workDir = path.join(stateDir, entry);
    const inspected = inspectHistoricalPlanWorkDir(workDir);
    if (inspected) {
      findings.push(inspected);
    }
  }
  if (findings.length === 0) {
    return undefined;
  }
  const described = findings
    .map((item) =>
      item.kind === "readable"
        ? `${item.dir} (appVersion=${item.appVersion})`
        : `${item.planPath} (unreadable: ${item.reason})`,
    )
    .join(", ");
  return `HOLD: Historical interrupted copy-and-swap state upgrade plan(s) found (${described}). In-product live database replacement is disabled for this pilot; activation stays stopped with all cached handles untouched and all plan/recovery files preserved. Stop and inhibit relaunch of ALL state-directory users and follow ${MANUAL_OFFLINE_RECOVERY_DOC}.`;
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
  const historicalHold = inspectPendingHistoricalUpgradePlanHold(stateDir);
  if (!hasPairRollback && !historicalHold) {
    return;
  }
  if (!hasPairRollback && historicalHold) {
    throw new Error(historicalHold);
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
      if (historicalHold) {
        throw new Error(historicalHold);
      }
    });
  } finally {
    await lock?.release();
  }
}
