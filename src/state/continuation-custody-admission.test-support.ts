import { defaultPayload } from "../infra/gateway-state-owner-record.js";
import {
  acquireGatewayStateOwner,
  captureGatewayStateOwner,
} from "../infra/gateway-state-owner.js";
import { invalidateSqliteDatabaseGuards } from "../infra/sqlite-database-admission.js";
import {
  admitContinuationCustodyRoot,
  awaitContinuationCustodyAdmission,
  closeContinuationCustodyAdmission,
} from "./continuation-custody-admission.js";
import { openOpenClawAgentDatabase } from "./openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";

export type ContinuationCustodyTestAdmission = {
  ready: () => Promise<void>;
  reload: () => Promise<void>;
  close: () => void;
};

export function acquireContinuationCustodyRootOwnerForTest(
  env: NodeJS.ProcessEnv = process.env,
  options: { custody?: AbortSignal } = {},
): { release(): void } | undefined {
  const stateDbPath = resolveOpenClawStateSqlitePath(env);
  if (captureGatewayStateOwner(stateDbPath)) {
    return undefined;
  }
  return acquireGatewayStateOwner({
    databasePath: stateDbPath,
    custody: options.custody,
    payload: { ...defaultPayload(stateDbPath), role: "gateway" },
  });
}

export async function admitContinuationCustodyForTest(
  env: NodeJS.ProcessEnv = process.env,
  options: { agents?: readonly string[]; custody?: AbortSignal } = {},
): Promise<ContinuationCustodyTestAdmission> {
  openOpenClawStateDatabase({ env });
  for (const agentId of options.agents ?? []) {
    openOpenClawAgentDatabase({ agentId, env });
  }
  const owner = acquireContinuationCustodyRootOwnerForTest(env, options);
  let closed = false;
  const close = () => {
    if (!closed) {
      closed = true;
      closeContinuationCustodyAdmission();
      owner?.release();
    }
  };
  try {
    if (!(await admitContinuationCustodyRoot({ env }))) {
      throw new Error("Continuation custody was not admitted for the test root");
    }
  } catch (error) {
    close();
    throw error;
  }
  const ready = async () => {
    if (!(await awaitContinuationCustodyAdmission({ env }))) {
      throw new Error("Continuation custody admission did not publish for the test root");
    }
  };
  return {
    ready,
    async reload() {
      invalidateSqliteDatabaseGuards("unscoped-write");
      await ready();
    },
    close,
  };
}

export async function withAdmittedContinuationCustody<T>(
  env: NodeJS.ProcessEnv,
  run: (admission: ContinuationCustodyTestAdmission) => Promise<T>,
): Promise<T> {
  const admission = await admitContinuationCustodyForTest(env);
  try {
    await admission.ready();
    return await run(admission);
  } finally {
    admission.close();
  }
}
