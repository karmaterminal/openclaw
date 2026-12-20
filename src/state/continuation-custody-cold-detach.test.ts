import { afterEach, describe, expect, it, vi } from "vitest";
import { replaceSessionEntry } from "../config/sessions/session-accessor.sqlite-entry.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { runSessionColdStorageMaintenance } from "../config/sessions/session-cold-storage.js";
import {
  maintenanceConfig,
  setColdArchiveTime,
  setTranscriptActivity,
} from "../config/sessions/session-cold-storage.test-support.js";
import { waitForSessionTranscriptIndexReconcile } from "../config/sessions/session-transcript-reconcile.js";
import { messageEvent } from "../config/sessions/transcript-message.test-support.js";
import { withEnvAsync } from "../test-utils/env.js";
import { evaluateContinuationCustodyPresence } from "./continuation-custody-presence.js";
import {
  adoptWithW1,
  createCustodyGateRoot,
  type CustodyGateRoot,
} from "./continuation-custody.gate.test-support.js";
import { closeOpenClawAgentDatabasesAsync } from "./openclaw-agent-db-lifecycle.js";

// mock-isolation: the control drives one explicit cold-storage pass; automatic retention stays out.
vi.mock("../config/sessions/session-accessor.sqlite-maintenance-kick.js", () => ({
  kickSessionEntryMaintenanceAfterWrite: () => {},
}));

const roots: CustodyGateRoot[] = [];
afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  for (const root of roots.splice(0)) {
    root.close();
  }
});

describe("custody gate G1 W6 on the cold-storage detach worker (design §11.1, §6.3 R3)", () => {
  it("a worker removal never publishes; after its commit the host reload publishes the proven removal", async () => {
    const root = createCustodyGateRoot(["main"]);
    roots.push(root);
    await withEnvAsync({ OPENCLAW_STATE_DIR: root.stateRoot }, async () => {
      await root.admit();
      const main = root.store("main");
      const scope = {
        agentId: "main",
        storePath: main.path,
        sessionId: "cold-current",
        sessionKey: "agent:main:cold-detach",
      };
      const options = { agentId: "main", path: main.path };
      const entry = {
        sessionId: scope.sessionId,
        updatedAt: 1,
        lifecycleRevision: "cold-revision",
      };
      await replaceSessionEntry(scope, entry);
      await replaceTranscriptEvents(scope, [
        { type: "session", id: scope.sessionId, version: 3 },
        messageEvent("question", null, { role: "user", content: "Question" }),
        messageEvent("answer", "question", { role: "assistant", content: "Answer" }),
      ]);
      await waitForSessionTranscriptIndexReconcile(options);
      await replaceSessionEntry(scope, entry);
      setTranscriptActivity(options, scope.sessionId, 1);
      await expect(
        runSessionColdStorageMaintenance({ config: maintenanceConfig(main.path) }),
      ).resolves.toMatchObject({ archivedTranscripts: 1 });
      setColdArchiveTime(options, 1);
      adoptWithW1(main.db, {
        agentId: "main",
        sessionKey: scope.sessionKey,
        turnRunId: "turn-k",
        entryId: "e1",
        existingSession: { sessionId: scope.sessionId, lifecycleRevision: "cold-revision" },
      });
      await replaceSessionEntry(scope, { ...entry, archivedAt: 1 });
      const hint = { agentId: "main", sessionKey: scope.sessionKey, env: root.env };
      expect(evaluateContinuationCustodyPresence(hint)).toEqual({
        verdict: "present",
        agentId: "main",
      });

      const config = maintenanceConfig(main.path);
      await expect(
        runSessionColdStorageMaintenance({
          config: {
            ...config,
            session: {
              store: main.path,
              maintenance: {
                coldStorage: { enabled: true, afterDays: 30, detachArchivedAfterDays: 1 },
              },
            },
          },
        }),
      ).resolves.toMatchObject({ detachedSessions: 1 });
      expect(
        main.db
          .prepare("SELECT dispatch_state FROM agent_delivery_adoptions WHERE entry_id = 'e1'")
          .get(),
      ).toEqual({ dispatch_state: "fenced_reset_rule_a" });
      await vi.waitFor(
        () => {
          expect(evaluateContinuationCustodyPresence(hint).verdict).toBe("absent");
        },
        { timeout: 10_000, interval: 25 },
      );
      expect(
        evaluateContinuationCustodyPresence({ turnRunId: "turn-k", env: root.env }).verdict,
      ).toBe("present");
    });
  });
});
