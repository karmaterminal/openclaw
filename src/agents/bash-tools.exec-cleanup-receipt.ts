import type {
  ManagedRun,
  ProcessExtinctionResult,
  ReleasedProcess,
} from "../process/supervisor/types.js";
import type { ProcessSession } from "./bash-process-registry.js";
import type { ExecCleanupDetails, ExecCleanupReceipt } from "./bash-tools.exec-result.types.js";

type CleanupRun = Pick<ManagedRun, "runId" | "cleanupEvidence">;

function receiptOwner(session: ProcessSession, run: CleanupRun | null) {
  const backend = run?.cleanupEvidence?.()?.backend;
  return {
    runId: run?.runId ?? session.id,
    ...(session.scopeKey ? { scopeKey: session.scopeKey } : {}),
    ...(backend ? { backend } : {}),
  };
}

export function recordExecCleanup(
  session: ProcessSession,
  run: CleanupRun | null,
  outcome: { status: "pending" | "unavailable" } | { status: "uncertain"; reason: string },
): void {
  session.cleanupReceipt = { ...receiptOwner(session, run), ...outcome };
}

export function recordExecExtinction(
  session: ProcessSession,
  run: CleanupRun,
  extinction: ProcessExtinctionResult,
  adoptedSessions?: ReadonlyMap<ReleasedProcess, string>,
): void {
  const owner = receiptOwner(session, run);
  const evidence = run.cleanupEvidence?.();
  let receipt: ExecCleanupReceipt;
  if (extinction?.status === "released") {
    receipt = {
      ...owner,
      status: "released",
      ...(evidence?.survivorsUnknown
        ? {}
        : {
            survivors: extinction.survivors.map((survivor) => {
              const sessionId = adoptedSessions?.get(survivor);
              return { ...survivor, ...(sessionId ? { sessionId } : {}) };
            }),
          }),
    };
  } else if (extinction?.status === "uncertain") {
    receipt = { ...owner, status: "uncertain", reason: extinction.reason };
  } else if (extinction?.status === "confirmed") {
    receipt = { ...owner, status: "confirmed", scope: "descendants" };
  } else if (evidence?.settled) {
    receipt = { ...owner, status: "confirmed", scope: evidence.settled };
  } else {
    receipt = { ...owner, status: "unavailable" };
  }
  session.cleanupReceipt = receipt;
}

export function execCleanupDetails(session: {
  readonly cleanupReceipt?: ExecCleanupReceipt;
  readonly finalizationFailed?: boolean;
}): { cleanup?: ExecCleanupDetails } {
  const receipt = session.cleanupReceipt;
  return receipt
    ? {
        cleanup: {
          ...receipt,
          ...(session.finalizationFailed ? { finalizationFailed: true } : {}),
        },
      }
    : {};
}
