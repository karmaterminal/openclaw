// A compaction whose place in the continuation ledger cannot be written. The compaction keeps its
// result, and the session adopts wakes again as soon as the database answers.
import "../../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs";
import { threadId } from "node:worker_threads";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../../config/io.runtime.js";
import {
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  appendTranscriptMessage,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { createDirectChatContext } from "../../gateway/server-chat.agent-events.test-helpers.js";
import { expectRpcResult } from "../../gateway/server-methods/rpc-response.test-support.js";
import { sessionCompactHandlers } from "../../gateway/server-methods/sessions-compact.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { installDatabaseProcessRole, withEngineStoreAdmission } from "./admission-scope.js";
import {
  mixedAgentConnection,
  mixedAgentPairs,
  useMixedAgentPair,
} from "./mixed-agent.conformance.test-support.js";

const lost = vi.hoisted(() => ({ begin: 0, finish: 0 }));
const NO_ANSWER = "the database does not answer";
const loseBegin = () => {
  if (lost.begin > 0) {
    lost.begin -= 1;
    throw new Error(NO_ANSWER);
  }
};
const loseFinish = () => {
  if (lost.finish > 0) {
    lost.finish -= 1;
    throw new Error(NO_ANSWER);
  }
};
// mock-isolation: Two lost answers; every write that is reached is real.
vi.mock("../../state/continuation-ledger-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/continuation-ledger-store.js")>();
  return {
    ...actual,
    beginSessionTransitionInWorker: async (
      ...args: Parameters<typeof actual.beginSessionTransitionInWorker>
    ) => {
      await actual.beginSessionTransitionInWorker(...args);
      loseBegin();
    },
    finishSessionTransitionInWorker: async (
      ...args: Parameters<typeof actual.finishSessionTransitionInWorker>
    ) => {
      loseFinish();
      return await actual.finishSessionTransitionInWorker(...args);
    },
  };
});
vi.mock("../../state/continuation-lineage-adoption.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../state/continuation-lineage-adoption.js")>();
  return {
    ...actual,
    beginSessionTransitionJournal: (
      ...args: Parameters<typeof actual.beginSessionTransitionJournal>
    ) => {
      const result = actual.beginSessionTransitionJournal(...args);
      loseBegin();
      return result;
    },
    commitSessionTransitionJournal: (
      ...args: Parameters<typeof actual.commitSessionTransitionJournal>
    ) => {
      loseFinish();
      return actual.commitSessionTransitionJournal(...args);
    },
  };
});

expect(threadId).toBe(0);
installDatabaseProcessRole("gateway");
let sequence = 0;

describe.skipIf(!mixedAgentConnection)("a compaction the ledger cannot follow", () => {
  for (const { stateEngine, agentEngine } of mixedAgentPairs) {
    describe(`${stateEngine} state, ${agentEngine} agent`, () => {
      const pair = useMixedAgentPair(stateEngine, agentEngine);
      beforeAll(() => {
        const configPath = process.env.OPENCLAW_CONFIG_PATH!;
        fs.writeFileSync(
          configPath,
          JSON.stringify({
            ...JSON.parse(fs.readFileSync(configPath, "utf8")),
            agents: { entries: { main: {} } },
          }),
        );
        resetConfigRuntimeState();
      });
      beforeEach(async () => {
        setRuntimeConfigSnapshot(await captureRuntimeConfigAsyncReader()());
      });
      afterEach(() => {
        lost.begin = 0;
        lost.finish = 0;
      });

      async function compact() {
        const id = `compaction-${++sequence}`;
        const scope = {
          agentId: "main",
          sessionKey: `agent:main:dashboard:${id}`,
          sessionId: id,
          storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
        };
        await replaceSessionEntry(scope, { sessionId: id, updatedAt: Date.now() });
        for (const content of ["First question", "Second question", "Third question"]) {
          await appendTranscriptMessage(scope, {
            cwd: pair.root,
            message: { role: "user", content, timestamp: 1 },
          });
        }
        const config = await captureRuntimeConfigAsyncReader()();
        const respond = vi.fn();
        const request = Promise.resolve(
          sessionCompactHandlers["sessions.compact"]!({
            req: { type: "req", id: "compact", method: "sessions.compact" },
            params: { key: scope.sessionKey, maxLines: 2 },
            client: null,
            isWebchatConnect: () => false,
            respond,
            context: createDirectChatContext({ getRuntimeConfig: () => config }),
          }),
        );
        const journal = () =>
          withEngineStoreAdmission(() =>
            openOpenClawAgentDatabase({ agentId: "main" })
              .db.prepare("SELECT status FROM session_transition_journal WHERE session_key = ?")
              .all(scope.sessionKey),
          );
        return { request, respond, journal };
      }

      it("keeps its result and closes the transition later when that write fails", async () => {
        lost.finish = 2;
        const { request, respond, journal } = await compact();
        await expect(request).resolves.toBeUndefined();
        expect(respond).toHaveBeenCalledOnce();
        expectRpcResult(respond, expect.objectContaining({ compacted: true }));
        expect(journal()).toEqual([{ status: "pending" }]);
        await vi.waitFor(() => expect(journal()).toEqual([{ status: "committed" }]), {
          timeout: 10_000,
          interval: 100,
        });
      });

      it("closes a transition whose start was written but not confirmed", async () => {
        lost.begin = 1;
        const { request, respond, journal } = await compact();
        await expect(request).resolves.toBeUndefined();
        expectRpcResult(respond, expect.objectContaining({ compacted: true }));
        expect(journal()).toEqual([{ status: "committed" }]);
      });
    });
  }
});
