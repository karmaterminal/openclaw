// Both continuation tools on a Gateway whose databases are on PostgreSQL. The databases, workers,
// main-thread guard and custody boot are real; only the turn a wake runs is scripted. The SQLite
// pair runs the same scenarios, so a difference between the engines shows as a failure.
import "../../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs";
import { threadId } from "node:worker_threads";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveContinuationRuntimeConfig } from "../../auto-reply/continuation/config.js";
import { holdContinuationSession } from "../../auto-reply/continuation/continuation-session.js";
import { runContinuationCustodyBoot } from "../../auto-reply/continuation/custody-boot.js";
import { resetContinuationCustodyProjection } from "../../auto-reply/continuation/custody/custody-projection.js";
import {
  hydrateContinuationCustody,
  listContinuationRecords,
} from "../../auto-reply/continuation/custody/custody-store.js";
import {
  resetWorkDispatchCustodyHooks,
  workDispatchCustodyHooks,
} from "../../auto-reply/continuation/work-dispatch-flow-mock.test-support.js";
import {
  dispatchPendingContinuationWork,
  resetContinuationWorkDispatchForTests,
  scheduleContinuationWork,
} from "../../auto-reply/continuation/work-dispatch.js";
import type { GetReplyOptions } from "../../auto-reply/get-reply-options.types.js";
import { captureRuntimeConfigAsyncReader } from "../../config/io.runtime.js";
import {
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { publishSystemEventStoreConfig } from "../../config/sessions/session-store-path.js";
import { createLiveGatewayHolder } from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { loadPendingSessionDeliveries } from "../session-delivery-queue-storage.js";
import { drainSystemEventEntries } from "../system-events.js";
import * as databaseAdmission from "./admission-scope.js";
import {
  mixedAgentConnection,
  mixedAgentPairs,
  useMixedAgentPair,
} from "./mixed-agent.conformance.test-support.js";

const world = vi.hoisted(() => ({
  turns: [] as string[],
  /** Runs inside the next turn, once its effect is committed. */
  duringTurn: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("../../auto-reply/reply/get-reply.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auto-reply/reply/get-reply.js")>()),
  getReplyFromConfig: async (ctx: { Body?: string }, opts?: GetReplyOptions) => {
    opts?.onPreparedAgentRunStart?.({ runId: opts.runId ?? "unnamed", transcriptStart: null });
    world.turns.push(ctx.Body ?? "");
    await world.duringTurn?.();
    opts?.onAgentRunTerminalOutcome?.("completed");
    return { text: "continued" };
  },
}));

// mock-isolation: The helper returns the real custody store with every export kept, adding test hooks and in-flight counting.
vi.mock("../../auto-reply/continuation/custody/custody-store.js", async (importOriginal) =>
  (
    await import("../../auto-reply/continuation/work-dispatch-flow-mock.test-support.js")
  ).wrapCustodyStoreForWorkDispatch(await importOriginal()),
);

const assertAllowed = databaseAdmission.assertEngineStoreExecutionAllowed;
expect(threadId).toBe(0);
databaseAdmission.installDatabaseProcessRole("gateway");

const RUNNING_RECOVERY_STALE_MS = 60_000;

describe.skipIf(!mixedAgentConnection)("continuation tools on each engine", () => {
  for (const { stateEngine, agentEngine } of mixedAgentPairs.filter(
    (pair) => pair.stateEngine === pair.agentEngine,
  )) {
    describe(`${stateEngine} databases`, () => {
      useMixedAgentPair(stateEngine, agentEngine);
      /** Databases the main thread tried to open; a swallowed refusal still counts. */
      const refusedOpens: string[] = [];
      let sequence = 0;
      let sessionKey = "";

      beforeAll(async () => {
        const configPath = process.env.OPENCLAW_CONFIG_PATH!;
        fs.writeFileSync(
          configPath,
          JSON.stringify({
            ...JSON.parse(fs.readFileSync(configPath, "utf8")),
            agents: {
              defaults: { continuation: { enabled: true, minDelayMs: 0 } },
              entries: { main: {} },
            },
          }),
        );
        resetConfigRuntimeState();
      });
      beforeEach(async () => {
        vi.spyOn(databaseAdmission, "assertEngineStoreExecutionAllowed").mockImplementation(() => {
          try {
            assertAllowed();
          } catch (error) {
            refusedOpens.push(new Error("main-thread open", { cause: error }).stack ?? "");
            throw error;
          }
        });
        setActivePluginRegistry(createEmptyPluginRegistry());
        const config = await captureRuntimeConfigAsyncReader()();
        publishSystemEventStoreConfig(config);
        setRuntimeConfigSnapshot(config);
        sessionKey = `agent:main:continuation-${++sequence}`;
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey },
          { sessionId: `head-${sequence}`, updatedAt: Date.now() },
        );
        await hydrateContinuationCustody();
      });
      afterEach(() => {
        vi.useRealTimers();
        resetWorkDispatchCustodyHooks();
        restart();
        resetPluginRuntimeStateForTest();
        vi.restoreAllMocks();
        world.turns.length = 0;
        world.duringTurn = undefined;
        refusedOpens.length = 0;
      });

      /** Drops process-local state; the databases stay. */
      function restart() {
        resetContinuationWorkDispatchForTests();
        resetContinuationCustodyProjection();
        resetGatewayWorkAdmission();
        drainSystemEventEntries(sessionKey);
      }
      const boot = () =>
        runContinuationCustodyBoot({
          armedAt: Date.now(),
          resolveGatewayContext: createLiveGatewayHolder(),
          whenSubagentRegistryActivated: async () => {},
        });
      /** The Gateway comes back once the claims of the dead one are stale. */
      const bootAfterCrash = async () => {
        world.duringTurn = undefined;
        resetWorkDispatchCustodyHooks();
        restart();
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + RUNNING_RECOVERY_STALE_MS + 1 });
        await boot();
      };
      const records = () => listContinuationRecords({ ownerSessionKey: sessionKey });
      const elect = (delaySeconds: number) =>
        scheduleContinuationWork({
          sessionKey,
          chainState: {
            currentChainCount: 0,
            chainStartedAt: Date.now(),
            accumulatedChainTokens: 0,
          },
          request: { reason: "send the weekly report", delaySeconds },
          config: resolveContinuationRuntimeConfig(),
        });

      it("holds a session synchronously through its own writes, until its head moves", async () => {
        const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
        const scope = { agentId: "main", sessionKey, storePath };
        const held = await holdContinuationSession(scope);
        try {
          expect(held.entry).toMatchObject({ sessionId: `head-${sequence}` });
          await upsertSessionEntryCore(scope, { ...held.entry!, displayName: "Renamed" });
          expect(held.isCurrent()).toBe(true);
          await upsertSessionEntryCore(scope, { sessionId: "successor", updatedAt: Date.now() });
          expect(held.isCurrent()).toBe(false);
        } finally {
          held.release();
        }
        const absent = await holdContinuationSession({
          ...scope,
          sessionKey: `${sessionKey}-none`,
        });
        expect(absent.entry).toBeUndefined();
        expect(absent.isCurrent()).toBe(false);
        expect(refusedOpens).toEqual([]);
      });

      describe("continue_work", () => {
        it("runs the promised turn once", async () => {
          expect(await elect(0)).toMatchObject({ scheduled: true });
          await dispatchPendingContinuationWork({ sessionKey });
          await vi.waitFor(async () =>
            expect(await records()).toMatchObject([{ status: "succeeded" }]),
          );
          expect(world.turns).toEqual([expect.stringContaining("send the weekly report")]);
          expect(refusedOpens).toEqual([]);
        });

        it("runs the promised turn once after a restart", async () => {
          expect(await elect(1)).toMatchObject({ scheduled: true });
          restart();
          await boot();
          await vi.waitFor(
            async () => expect(await records()).toMatchObject([{ status: "succeeded" }]),
            { timeout: 10_000 },
          );
          expect(world.turns).toHaveLength(1);
          expect(refusedOpens).toEqual([]);
        });

        it("runs the turn once when the Gateway died between the claim and the turn", async () => {
          workDispatchCustodyHooks.diesBefore = (updates) =>
            updates.some((update) => update.patch.stateJson?.includes('"turnStart"'));
          await elect(0);
          void dispatchPendingContinuationWork({ sessionKey });
          await vi.waitFor(async () =>
            expect(await records()).toMatchObject([{ status: "running" }]),
          );
          expect(world.turns).toEqual([]);
          await bootAfterCrash();
          await vi.waitFor(
            async () => expect(await records()).toMatchObject([{ status: "succeeded" }]),
            { timeout: 10_000 },
          );
          expect(world.turns).toHaveLength(1);
          expect(refusedOpens).toEqual([]);
        });

        it("never runs the turn again when the Gateway died inside it, and says so", async () => {
          world.duringTurn = () => new Promise(() => {});
          await elect(0);
          void dispatchPendingContinuationWork({ sessionKey });
          await vi.waitFor(() => expect(world.turns).toHaveLength(1));
          await bootAfterCrash();
          await vi.waitFor(
            async () =>
              expect(await records()).toMatchObject([
                { status: "failed", failureReason: "turn-started-delivery-unconfirmed" },
              ]),
            { timeout: 10_000 },
          );
          expect(world.turns).toHaveLength(1);
          const notices = (
            await loadPendingSessionDeliveries(
              captureOpenClawStateWorkerContext({ env: process.env }),
            )
          ).filter((entry) => entry.kind === "systemEvent" && entry.sessionKey === sessionKey);
          expect(notices).toMatchObject([
            { text: expect.stringContaining("[continuation:work-turn-interrupted]") },
          ]);
          expect(refusedOpens).toEqual([]);
        });
      });
    });
  }
});
