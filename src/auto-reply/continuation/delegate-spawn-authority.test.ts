import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import { resolveSqliteTargetFromSessionStorePath } from "../../config/sessions/session-sqlite-target.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.js";
import { withTestDir } from "../../test-helpers/temp-dir.js";
import { abortContinuationDispatchClaims } from "./continuation-dispatch-claims.js";
import type { ContinuationSessionHold } from "./continuation-session.js";
import {
  createContinuationOwnerSessionLoader,
  registerContinuationDelegateDispatchClaim,
} from "./delegate-spawn-authority.js";

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  resetConfigRuntimeState();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** A held owner whose head is whatever `current` says now. */
function heldOwner(current: () => SessionEntry | undefined): ContinuationSessionHold {
  const entry = current();
  return {
    entry,
    isCurrent: () => entry !== undefined && current()?.sessionId === entry.sessionId,
    release: () => {},
  };
}

describe("continuation delegate claim construction", () => {
  it("loads a non-main global owner from its resolved SQLite partition", async () => {
    await withTestDir({ prefix: "openclaw-continuation-owner-" }, async (dir) => {
      const stateDir = path.join(dir, "state");
      const storePath = path.join(dir, "shared-sessions.json");
      const sessionKey = "global-continuation-owner";
      vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
      setRuntimeConfigSnapshot({
        agents: {
          ownership: "explicit",
          defaults: { systemAgent: { agentId: "main" } },
          entries: { main: {}, research: {} },
        },
        session: { scope: "global", store: storePath },
      });
      replaceSessionEntrySync(
        {
          agentId: "research",
          defaultAgentId: "main",
          storePath,
          sessionKey,
        },
        {
          sessionId: "research-session",
          lifecycleRevision: "research-revision",
          updatedAt: 1,
        },
      );
      const researchPath = resolveSqliteTargetFromSessionStorePath(storePath, {
        agentId: "research",
        defaultAgentId: "main",
      }).path;
      const mainPath = resolveSqliteTargetFromSessionStorePath(storePath, {
        agentId: "main",
        defaultAgentId: "main",
      }).path;
      expect(fs.existsSync(researchPath)).toBe(true);
      expect(fs.existsSync(mainPath)).toBe(false);

      const ownerSession = createContinuationOwnerSessionLoader(sessionKey, "research");

      expect(ownerSession.agentId).toBe("research");
      expect(await ownerSession.load()).toMatchObject({
        sessionId: "research-session",
        lifecycleRevision: "research-revision",
      });
      expect(fs.existsSync(mainPath)).toBe(false);
    });
  });

  it("does not leave a claim registered when loading owner identity throws", async () => {
    const abortSpy = vi.spyOn(AbortController.prototype, "abort");
    const ownerSessionKey = "agent:main:owner-load-throws";

    await expect(
      registerContinuationDelegateDispatchClaim({
        controller: "pending",
        delegate: { task: "must not leak a claim" },
        ownerSession: {
          agentId: "main",
          hold: async () => {
            throw new Error("owner store unavailable");
          },
        },
        ownerSessionKey,
      }),
    ).rejects.toThrow("owner store unavailable");

    abortContinuationDispatchClaims(ownerSessionKey);
    expect(abortSpy).not.toHaveBeenCalled();
  });

  it("rejects a missing source owner without leaving a claim registered", async () => {
    const abortSpy = vi.spyOn(AbortController.prototype, "abort");
    const ownerSessionKey = "agent:main:missing-owner";

    await expect(
      registerContinuationDelegateDispatchClaim({
        controller: "pending",
        delegate: { task: "must not register" },
        ownerSession: { agentId: "main", hold: async () => heldOwner(() => undefined) },
        ownerSessionKey,
      }),
    ).rejects.toThrow("Continuation delegate source session owner is unavailable.");

    abortContinuationDispatchClaims(ownerSessionKey);
    expect(abortSpy).not.toHaveBeenCalled();
  });

  it.each(["gateway-dispatch", "final-acceptance"] as const)(
    "rejects an owner deleted before %s",
    async (boundary) => {
      const ownerSessionKey = `agent:main:deleted-${boundary}`;
      let current: { sessionId: string; lifecycleRevision: string; updatedAt: number } | undefined =
        {
          sessionId: "session-1",
          lifecycleRevision: "revision-1",
          updatedAt: 1,
        };
      const claim = await registerContinuationDelegateDispatchClaim({
        controller: "pending",
        delegate: { task: "owned delegate" },
        ownerSession: { agentId: "main", hold: async () => heldOwner(() => current) },
        ownerSessionKey,
      });
      current = undefined;

      expect(() => claim.authority.assertCurrent(boundary, null)).toThrow(
        "Continuation delegate source session lifecycle changed.",
      );
      claim.release();
    },
  );

  it("returns the persisted owner and rejects a replaced lifecycle", async () => {
    const ownerSessionKey = "agent:main:owner";
    let current = {
      sessionId: "session-1",
      lifecycleRevision: "revision-1",
      updatedAt: 1,
    };
    const claim = await registerContinuationDelegateDispatchClaim({
      controller: "pending",
      delegate: { task: "owned delegate" },
      ownerSession: {
        agentId: "main",
        hold: async () => heldOwner(() => current),
      },
      ownerSessionKey,
    });

    expect(claim.ownerAgentId).toBe("main");
    expect(() => claim.authority.assertCurrent("gateway-dispatch")).not.toThrow();
    current = {
      sessionId: "session-2",
      lifecycleRevision: "revision-2",
      updatedAt: 2,
    };
    expect(() => claim.authority.assertCurrent("registry-acceptance")).toThrow(
      "Continuation delegate source session lifecycle changed.",
    );
    claim.release();
  });

  it("sees a reset that lands while the owner is being read", async () => {
    const ownerSessionKey = "agent:main:reset-during-read";
    let finishRead = () => {};
    const read = new Promise<void>((resolve) => {
      finishRead = resolve;
    });
    const registering = registerContinuationDelegateDispatchClaim({
      controller: "pending",
      delegate: { task: "owned delegate" },
      ownerSession: {
        agentId: "main",
        hold: async () => {
          await read;
          return heldOwner(() => ({ sessionId: "session-1", updatedAt: 1 }));
        },
      },
      ownerSessionKey,
    });
    abortContinuationDispatchClaims(ownerSessionKey);
    finishRead();
    const claim = await registering;

    expect(() => claim.authority.assertCurrent("gateway-dispatch", null)).toThrow(
      "Continuation delegate admission closed.",
    );
    claim.release();
  });
});
