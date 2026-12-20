import "./server-start.js";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { wrapToolWithBeforeToolCallHook } from "../agents/agent-tools.before-tool-call.wrapper.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { acquireContinuationCustodyRootOwnerForTest } from "../state/continuation-custody-admission.test-support.js";
import { ContinuationEffectBlockedError } from "../state/continuation-turn-context.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db-cache.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { createPluginEnabledGatewayTestEnv } from "./test-helpers.env.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

const ADOPTED_TURN = "turn-adopted-before-startup";

function seedAdoptedTurn(state: OpenClawTestState): void {
  // SAFETY: the startup proof runs on the all-SQLite process the custody owner serves.
  const db = openOpenClawAgentDatabase({ agentId: "main", env: state.env }).db as DatabaseSync;
  db.prepare(
    `INSERT INTO agent_delivery_adoptions(
      entry_id, root_entry_id, source_record_id, origin_summary_json,
      adopted_turn_run_id, execution_turn_run_id, execution_turn_generation,
      execution_boot_epoch, adoption_fencing_generation, dispatch_attempt_seq,
      agent_id, session_key, owner_lineage_id, recovery_principal_id,
      authority_epoch, adopted_session_id, adopted_lifecycle_revision,
      adopted_recipient_epoch, dispatch_target_session_id,
      dispatch_target_lifecycle_revision, dispatch_target_recipient_epoch,
      transcript_event_seq, dispatch_state, adopted_at, updated_at
    ) VALUES ('entry-1', 'entry-1', 'src-1', '{}', ?, ?, 1, 1, 1, 1, 'main', 'agent:main:other',
      'lin-1', 'p-1', 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, 'sent_completed', ?, ?)`,
  ).run(ADOPTED_TURN, ADOPTED_TURN, Date.now(), Date.now());
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
}

async function startGateway(options: { owner: "gateway" | "none" | AbortSignal }) {
  const state = await createOpenClawTestState({
    label: "custody-startup",
    env: createPluginEnabledGatewayTestEnv(),
  });
  cleanups.push(() => state.cleanup());
  seedAdoptedTurn(state);
  if (options.owner instanceof AbortSignal) {
    const owner = acquireContinuationCustodyRootOwnerForTest(state.env, {
      custody: options.owner,
    });
    cleanups.push(() => owner?.release());
  }
  const token = "custody-startup-token";
  const cfg = {
    gateway: {
      mode: "local",
      auth: { mode: "token", token },
      controlUi: { enabled: false },
      reload: { mode: "off" },
    },
    agents: { defaults: { workspace: state.workspaceDir, skipBootstrap: true } },
    hooks: { enabled: false },
  } satisfies OpenClawConfig;
  await state.writeConfig(cfg);
  const gateway = await startGatewayWithClient({
    ...(options.owner === "gateway" ? { continuationCustodyOwner: true as const } : {}),
    cfg,
    configPath: state.configPath,
    token,
  });
  cleanups.push(async () => {
    await disconnectGatewayClient(gateway.client);
    await gateway.server.close({ reason: "custody startup proof done" });
  });
  await gateway.server.startupSettled;
  return state;
}

function hintedTool(turnRunId: string) {
  const execute = vi.fn(async () => ({
    content: [{ type: "text" as const, text: "executed" }],
    details: {},
  }));
  const tool: AnyAgentTool = {
    name: "custody_startup_mutating_tool",
    label: "custody_startup_mutating_tool",
    description: "Mutating tool",
    parameters: {},
    execute,
  };
  return {
    execute,
    wrapped: wrapToolWithBeforeToolCallHook(tool, {
      agentId: "main",
      sessionKey: "agent:main:main",
      runId: turnRunId,
    }),
  };
}

async function refusalOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
    return undefined;
  } catch (error) {
    if (error instanceof ContinuationEffectBlockedError) {
      return error.detail ?? error.reason;
    }
    throw error;
  }
}

describe("Gateway startup admits continuation custody before hinted calls", () => {
  it("answers hinted tool calls from the startup load with zero parent-thread SQL", async () => {
    await startGateway({ owner: "gateway" });
    const fresh = hintedTool("turn-after-startup");
    const adopted = hintedTool(ADOPTED_TURN);
    const sql = observeHostDataSql();
    let freshRefusal: string | undefined;
    let adoptedRefusal: string | undefined;
    try {
      freshRefusal = await refusalOf(() => fresh.wrapped.execute("call-fresh", {}));
      adoptedRefusal = await refusalOf(() => adopted.wrapped.execute("call-adopted", {}));
    } finally {
      sql.restore();
    }
    expect(sql.queries).toEqual([]);
    expect(freshRefusal).toBeUndefined();
    expect(fresh.execute).toHaveBeenCalledOnce();
    expect(adoptedRefusal).toBe("present");
    expect(adopted.execute).not.toHaveBeenCalled();
  });

  it("refuses hinted calls when startup could not admit custody (no root owner)", async () => {
    await startGateway({ owner: "none" });
    const fresh = hintedTool("turn-unadmitted");
    expect(await refusalOf(() => fresh.wrapped.execute("call-unadmitted", {}))).toMatch(
      /^(root_not_admitted|roster_unknown)$/,
    );
    expect(fresh.execute).not.toHaveBeenCalled();
  });

  it("refuses hinted calls after the root owner is lost", async () => {
    const lost = new AbortController();
    await startGateway({ owner: lost.signal });
    const before = hintedTool("turn-before-loss");
    expect(await refusalOf(() => before.wrapped.execute("call-before", {}))).toBeUndefined();
    lost.abort(new Error("custody startup proof: root owner lost"));
    const after = hintedTool("turn-after-loss");
    expect(await refusalOf(() => after.wrapped.execute("call-after", {}))).toMatch(
      /^(stale_epoch|owner_unknown|root_not_admitted|roster_unknown)$/,
    );
    expect(after.execute).not.toHaveBeenCalled();
  });
});
