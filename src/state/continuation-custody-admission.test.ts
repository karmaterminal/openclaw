import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { readGatewayLockProcessNamespace } from "../infra/gateway-lock-payload.js";
import { acquireGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { admitContinuationCustodyRoot } from "./continuation-custody-admission.js";
import {
  admitContinuationCustodyForTest,
  type ContinuationCustodyTestAdmission,
} from "./continuation-custody-admission.test-support.js";
import { ContinuationCustodyWriteRefusedError } from "./continuation-custody-presence.js";
import {
  claimContinuationEffectOperation,
  computeEffectPayloadDigest,
} from "./continuation-effect-ledger.js";
import {
  claimActiveContinuationEffect,
  ContinuationEffectBlockedError,
} from "./continuation-turn-context.js";
import { closeOpenClawAgentDatabasesForTest } from "./openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "./openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "./openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";

const roots: string[] = [];
const releases: Array<() => void> = [];

afterEach(() => {
  for (const release of releases.splice(0).toReversed()) {
    release();
  }
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function createRoot() {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "custody-admission-"));
  roots.push(stateRoot);
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateRoot };
  openOpenClawStateDatabase({ env });
  // SAFETY: the admission controls run on the all-SQLite process the custody owner serves.
  const db = openOpenClawAgentDatabase({ agentId: "main", env }).db as DatabaseSync;
  return { env, db };
}

function acquireOwner(env: NodeJS.ProcessEnv) {
  const owner = acquireGatewayStateOwner({
    databasePath: resolveOpenClawStateSqlitePath(env),
    payload: {
      role: "gateway",
      pid: process.pid,
      createdAt: new Date().toISOString(),
      configPath: path.join(env.OPENCLAW_STATE_DIR ?? "", "openclaw.json"),
      processNamespace: readGatewayLockProcessNamespace(),
    },
  });
  releases.push(() => owner.release());
  return owner;
}

function track(admission: ContinuationCustodyTestAdmission) {
  releases.push(admission.close);
  return admission;
}

function hintedClaim(env: NodeJS.ProcessEnv, turnRunId: string) {
  return () =>
    claimActiveContinuationEffect({
      effectKind: "tool",
      conflictScopeKey: "tool:write",
      payload: { tool: "write" },
      routeHint: { agentId: "main", sessionKey: "agent:main:main", turnRunId, env },
    });
}

function claimTurn(db: DatabaseSync, turnRunId: string) {
  return claimContinuationEffectOperation(db, {
    turnRunId,
    entryIds: ["entry-1"],
    rootEntryIds: ["root-1"],
    effectKind: "tool",
    conflictScopeKey: "tool:write",
    payloadDigestSha256: computeEffectPayloadDigest({ tool: "write" }),
    payloadJson: JSON.stringify({ tool: "write" }),
    now: Date.now(),
  });
}

function refusalDetail(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof ContinuationEffectBlockedError) {
      return error.detail;
    }
    if (error instanceof ContinuationCustodyWriteRefusedError) {
      return error.reason;
    }
    throw error;
  }
  return undefined;
}

describe("continuation custody admission", () => {
  it("leaves an ownerless root unadmitted: hinted calls and custody writes refuse", async () => {
    const { env, db } = createRoot();
    expect(await admitContinuationCustodyRoot({ env })).toBeUndefined();
    expect(refusalDetail(hintedClaim(env, "turn-ownerless"))).toMatch(
      /^(root_not_admitted|roster_unknown)$/,
    );
    expect(refusalDetail(() => claimTurn(db, "turn-ownerless"))).toMatch(
      /^(not_admitted|owner_unknown)$/,
    );
    expect(db.prepare(`SELECT COUNT(*) AS n FROM agent_turn_effect_inventory`).get()).toEqual({
      n: 0,
    });
  });

  it("keeps an owned root unadmitted until the admission path runs", () => {
    const { env, db } = createRoot();
    acquireOwner(env);
    expect(refusalDetail(hintedClaim(env, "turn-unadmitted"))).toMatch(
      /^(root_not_admitted|roster_unknown)$/,
    );
    expect(refusalDetail(() => claimTurn(db, "turn-unadmitted"))).toMatch(
      /^(not_admitted|owner_unknown)$/,
    );
  });

  it("admits through the production path, then answers from the published custody", async () => {
    const { env, db } = createRoot();
    const custody = track(await admitContinuationCustodyForTest(env));
    await custody.ready();
    expect(refusalDetail(hintedClaim(env, "turn-admitted"))).toBeUndefined();
    expect(claimTurn(db, "turn-admitted").admitted).toBe(true);
    expect(refusalDetail(hintedClaim(env, "turn-admitted"))).toBe("present");
    expect(refusalDetail(hintedClaim(env, "turn-other"))).toBeUndefined();
  });

  it("refuses every hinted call and custody write after the root owner is lost", async () => {
    const { env, db } = createRoot();
    const lost = new AbortController();
    const custody = track(await admitContinuationCustodyForTest(env, { custody: lost.signal }));
    await custody.ready();
    expect(refusalDetail(hintedClaim(env, "turn-before-loss"))).toBeUndefined();
    lost.abort(new Error("test root owner lost"));
    expect(refusalDetail(hintedClaim(env, "turn-after-loss"))).toMatch(
      /^(stale_epoch|owner_unknown|root_not_admitted|roster_unknown)$/,
    );
    expect(refusalDetail(() => claimTurn(db, "turn-after-loss"))).toMatch(
      /^(not_admitted|owner_unknown)$/,
    );
    expect(
      await custody.ready().then(
        () => "published",
        () => "refused",
      ),
    ).toBe("refused");
  });

  it("publishes a host store registration with the roster at commit, then loads the new store", async () => {
    const { env } = createRoot();
    const custody = track(await admitContinuationCustodyForTest(env));
    await custody.ready();
    openOpenClawAgentDatabase({ agentId: "ops", env });
    expect(refusalDetail(hintedClaim(env, "turn-new-store"))).not.toBe("roster_unknown");
    await custody.ready();
    expect(refusalDetail(hintedClaim(env, "turn-new-store"))).toBeUndefined();
  });

  it("refuses nothing when an already registered store registers again", async () => {
    const { env } = createRoot();
    const custody = track(await admitContinuationCustodyForTest(env));
    await custody.ready();
    closeOpenClawAgentDatabasesForTest();
    openOpenClawAgentDatabase({ agentId: "main", env });
    expect(refusalDetail(hintedClaim(env, "turn-reregistered"))).toBeUndefined();
  });

  it("reloads what an earlier owner published when a new owner admits the same root", async () => {
    const { env } = createRoot();
    const first = await admitContinuationCustodyForTest(env);
    await first.ready();
    first.close();
    const second = track(await admitContinuationCustodyForTest(env));
    await second.ready();
    expect(refusalDetail(hintedClaim(env, "turn-second-owner"))).toBeUndefined();
  });

  it("refuses with not_loaded when a covered store cannot be read at admission", async () => {
    const { env } = createRoot();
    const store = openOpenClawAgentDatabase({ agentId: "main", env }).path;
    fs.chmodSync(store, 0o000);
    releases.push(() => fs.chmodSync(store, 0o600));
    const custody = track(await admitContinuationCustodyForTest(env));
    await expect(custody.ready()).rejects.toThrow(/did not publish/);
    expect(refusalDetail(hintedClaim(env, "turn-unreadable"))).toBe("not_loaded");
  });
});
