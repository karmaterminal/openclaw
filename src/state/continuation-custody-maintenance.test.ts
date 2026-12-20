import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  admitContinuationCustodyForTest,
  type ContinuationCustodyTestAdmission,
} from "./continuation-custody-admission.test-support.js";
import { startCustodyReaderWorker } from "./continuation-custody.gate.test-support.js";
import {
  claimActiveContinuationEffect,
  ContinuationEffectBlockedError,
} from "./continuation-turn-context.js";
import {
  invalidateOpenClawAgentDatabaseIntegrityBeforeMutation,
  runWithAgentDatabaseMaintenanceAuthority,
} from "./openclaw-agent-db-lease.js";
import { closeOpenClawAgentDatabasesForTest } from "./openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "./openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "./openclaw-state-db-cache.js";
import type { OpenClawStateLeaseContext } from "./openclaw-state-lease-context.js";

const roots: string[] = [];
const admissions: ContinuationCustodyTestAdmission[] = [];

afterEach(() => {
  for (const admission of admissions.splice(0)) {
    admission.close();
  }
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function admittedStore() {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "custody-maintenance-"));
  roots.push(stateRoot);
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateRoot };
  const store = openOpenClawAgentDatabase({ agentId: "main", env }).path;
  const custody = await admitContinuationCustodyForTest(env);
  admissions.push(custody);
  await custody.ready();
  return { env, store, custody };
}

const authority: OpenClawStateLeaseContext = {
  signal: new AbortController().signal,
  assertCurrent() {},
  assertOwned() {},
  assertOwnedInTransaction() {},
};

const REFUSED_WHILE_HELD = /^(writer_in_flight|not_loaded|stale_epoch)$/;

async function reloadHeldFor(custody: ContinuationCustodyTestAdmission, ms: number) {
  const reload = custody.ready().then(
    () => "published" as const,
    () => "failed" as const,
  );
  const outcome = await Promise.race([
    reload,
    new Promise<"held">((resolve) => {
      setTimeout(() => resolve("held"), ms);
    }),
  ]);
  return { outcome, reload };
}

function refusal(env: NodeJS.ProcessEnv, turnRunId: string): string | undefined {
  try {
    claimActiveContinuationEffect({
      effectKind: "tool",
      conflictScopeKey: "tool:write",
      payload: { tool: "write" },
      routeHint: { agentId: "main", sessionKey: "agent:main:main", turnRunId, env },
    });
    return undefined;
  } catch (error) {
    if (error instanceof ContinuationEffectBlockedError) {
      return error.detail ?? error.reason;
    }
    throw error;
  }
}

describe("maintenance writes hold the unscoped custody bracket (D12)", () => {
  it("N12: refuses on the maintenance thread until the authority scope settles, then reloads", async () => {
    const { env, store, custody } = await admittedStore();
    expect(refusal(env, "turn-n12")).toBeUndefined();
    const release = createDeferred<void>();
    const invalidated = createDeferred<void>();
    const inside: Array<string | undefined> = [];
    const running = runWithAgentDatabaseMaintenanceAuthority(authority, store, async () => {
      invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(store);
      inside.push(refusal(env, "turn-n12"));
      invalidated.resolve();
      await release.promise;
      inside.push(refusal(env, "turn-n12"));
    });
    await invalidated.promise;
    const held = await reloadHeldFor(custody, 300);
    expect(held.outcome).toBe("held");
    expect(refusal(env, "turn-n12")).toMatch(REFUSED_WHILE_HELD);
    release.resolve();
    await running;
    expect(inside).toHaveLength(2);
    for (const reason of inside) {
      expect(reason).toMatch(REFUSED_WHILE_HELD);
    }
    expect(await held.reload).toBe("published");
    expect(refusal(env, "turn-n12")).toBeUndefined();
  });

  it("N12(c): a failed maintenance run settles as unknown and never republishes the old snapshot", async () => {
    const { env, store, custody } = await admittedStore();
    await expect(
      runWithAgentDatabaseMaintenanceAuthority(authority, store, async () => {
        invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(store);
        throw new Error("maintenance failed");
      }),
    ).rejects.toThrow("maintenance failed");
    expect(refusal(env, "turn-n12c")).toMatch(REFUSED_WHILE_HELD);
    await custody.ready();
    expect(refusal(env, "turn-n12c")).toBeUndefined();
  });

  it("holds an unscoped caller's bracket until the caller disposes it", async () => {
    const { env, store, custody } = await admittedStore();
    let held: Awaited<ReturnType<typeof reloadHeldFor>>;
    {
      using custodyBrackets = new DisposableStack();
      custodyBrackets.use(invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(store));
      held = await reloadHeldFor(custody, 300);
      expect(held.outcome).toBe("held");
      expect(refusal(env, "turn-unscoped")).toMatch(REFUSED_WHILE_HELD);
    }
    expect(await held.reload).toBe("published");
    expect(refusal(env, "turn-unscoped")).toBeUndefined();
  });

  it("N12 on a worker: a reader that captured the store before the bracket refuses", async () => {
    const { env, store } = await admittedStore();
    const reader = startCustodyReaderWorker({
      hint: { agentId: "main", sessionKey: "agent:main:main", turnRunId: "turn-worker", env },
      pauseAfterLocations: [store],
    });
    try {
      await reader.paused();
      const release = createDeferred<void>();
      const running = runWithAgentDatabaseMaintenanceAuthority(authority, store, async () => {
        invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(store);
        await release.promise;
      });
      await Promise.resolve();
      reader.resume();
      const verdict = await reader.verdict();
      release.resolve();
      await running;
      expect(verdict).toMatchObject({ verdict: "unknown" });
      expect(["writer_in_flight", "stale_epoch", "not_loaded"]).toContain(
        verdict.verdict === "unknown" ? verdict.reason : "",
      );
    } finally {
      await reader.close();
    }
  });
});
