// Both continuation tools on a Gateway whose databases are on PostgreSQL. The databases, workers,
// main-thread guard and custody boot are real; only the turn a wake runs is scripted. The SQLite
// pair runs the same scenarios, so a difference between the engines shows as a failure.
import "../../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs";
import { threadId } from "node:worker_threads";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { routeSubagentContinuationReturn } from "../../agents/subagent-announce.continuation-return.js";
import { getSubagentRunByChildSessionKey } from "../../agents/subagents/registry/subagent-registry-read.js";
import {
  addSubagentRunForTests,
  resetSubagentRegistryForTests,
} from "../../agents/subagents/registry/subagent-registry.test-helpers.js";
import type { SpawnSubagentContext } from "../../agents/subagents/spawn/subagent-spawn-contract.js";
import type { SpawnSubagentParams } from "../../agents/subagents/spawn/subagent-spawn.js";
import { resolveContinuationRuntimeConfig } from "../../auto-reply/continuation/config.js";
import { holdContinuationSession } from "../../auto-reply/continuation/continuation-session.js";
import { runContinuationCustodyBoot } from "../../auto-reply/continuation/custody-boot.js";
import { resetContinuationCustodyProjection } from "../../auto-reply/continuation/custody/custody-projection.js";
import {
  hydrateContinuationCustody,
  listContinuationRecords,
} from "../../auto-reply/continuation/custody/custody-store.js";
import { ensureContinuationCustodySchema } from "../../auto-reply/continuation/custody/custody-store.worker.js";
import { CONTINUATION_SPAWN_INTERRUPTED_NOTICE_TAG } from "../../auto-reply/continuation/custody/spawn-interrupted-notice.js";
import {
  dispatchToolDelegates,
  resetDelegateDispatchHedgesForTests,
} from "../../auto-reply/continuation/delegate-dispatch.js";
import { enqueuePendingDelegate } from "../../auto-reply/continuation/delegate-store.js";
import { resolveContinuationRecipientAgentIds } from "../../auto-reply/continuation/recipient-authority-binding.js";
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
import { getRuntimeConfig } from "../../config/config.js";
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
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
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
  spawns: [] as string[],
  /** The requesting session, as the real spawn records it on the run. */
  requester: { completionRequesterSessionId: "", completionRequesterLifecycleRevision: "" },
  /** Runs once the spawn owner is called, before it checks its admission. */
  beforeSpawn: undefined as (() => Promise<void>) | undefined,
  /** Runs once the child is registered, before the spawn answers. */
  afterSpawn: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("../../agents/subagents/spawn/subagent-spawn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/subagents/spawn/subagent-spawn.js")>()),
  spawnSubagentDirect: async (params: SpawnSubagentParams, ctx: SpawnSubagentContext) => {
    await world.beforeSpawn?.();
    try {
      ctx.continuationDelegateAdmission?.assertCurrent("gateway-dispatch");
    } catch (error) {
      return { status: "cancelled", failurePhase: "initialize", error: String(error) };
    }
    const runId = params.continuationChildRunId!;
    const childSessionKey = `agent:main:subagent:${runId}`;
    world.spawns.push(params.task);
    await addSubagentRunForTests({
      runId,
      childSessionKey,
      requesterSessionKey: ctx.agentSessionKey!,
      ...world.requester,
    });
    await world.afterSpawn?.();
    return { status: "accepted", childSessionKey, runId };
  },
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
          { sessionId: `head-${sequence}`, lifecycleRevision: "first", updatedAt: Date.now() },
        );
        world.requester = {
          completionRequesterSessionId: `head-${sequence}`,
          completionRequesterLifecycleRevision: "first",
        };
        await hydrateContinuationCustody();
      });
      afterEach(async () => {
        vi.useRealTimers();
        await resetSubagentRegistryForTests({ persist: false });
        resetWorkDispatchCustodyHooks();
        restart();
        resetPluginRuntimeStateForTest();
        vi.restoreAllMocks();
        world.turns.length = 0;
        world.duringTurn = undefined;
        world.spawns.length = 0;
        world.beforeSpawn = undefined;
        world.afterSpawn = undefined;
        refusedOpens.length = 0;
      });

      /** Drops process-local state; the databases stay. */
      function restart() {
        resetContinuationWorkDispatchForTests();
        resetDelegateDispatchHedgesForTests();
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
        world.beforeSpawn = undefined;
        world.afterSpawn = undefined;
        resetWorkDispatchCustodyHooks();
        restart();
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + RUNNING_RECOVERY_STALE_MS + 1 });
        await boot();
      };
      const notices = async () =>
        (
          await loadPendingSessionDeliveries(
            captureOpenClawStateWorkerContext({ env: process.env }),
          )
        ).filter((entry) => entry.kind === "systemEvent" && entry.sessionKey === sessionKey);
      const delegate = (delayMs = 0) =>
        enqueuePendingDelegate(sessionKey, { task: "publish the release notes", delayMs });
      const dispatchDelegates = () =>
        dispatchToolDelegates({
          sessionKey,
          chainState: {
            currentChainCount: 0,
            chainStartedAt: Date.now(),
            accumulatedChainTokens: 0,
          },
          ctx: { sessionKey },
          maxChainLength: 10,
        });
      const records = () => listContinuationRecords({ ownerSessionKey: sessionKey });
      const elect = (delaySeconds: number) =>
        scheduleContinuationWork({
          sessionKey,
          chainState: {
            currentChainCount: 0,
            chainStartedAt: Date.now(),
            accumulatedChainTokens: 0,
          },
          // As the reply runner asks at the end of a turn for a sender without operator access.
          request: {
            reason: "send the weekly report",
            delaySeconds,
            elector: { kind: "ordinary" },
          },
          config: resolveContinuationRuntimeConfig(),
        });

      it("installs the whole custody schema on first use, and keeps it on the next", () => {
        const present = databaseAdmission.withEngineStoreAdmission(() =>
          runOpenClawStateWriteTransaction(({ db }) => {
            ensureContinuationCustodySchema(db);
            ensureContinuationCustodySchema(db);
            return [
              "continuation_records",
              "continuation_fold_cohorts",
              "continuation_fold_cohort_members",
              "continuation_fold_cohort_targets",
            ].filter((table) => tableExists(db, table));
          }),
        );
        expect(present).toHaveLength(4);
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

      // Continuation runs only in PostgreSQL.
      if (stateEngine === "postgres") {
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
            expect(await notices()).toMatchObject([
              { text: expect.stringContaining("[continuation:work-turn-interrupted]") },
            ]);
            expect(refusedOpens).toEqual([]);
          });
        });
      }

      describe("continue_delegate", () => {
        it("spawns the promised delegate once", async () => {
          await delegate();
          expect(await dispatchDelegates()).toMatchObject({ dispatched: 1, rejected: 0 });
          expect(await records()).toMatchObject([
            { status: "succeeded", handoff: { target: "subagent_runs" } },
          ]);
          expect(world.spawns).toEqual([expect.stringContaining("publish the release notes")]);
          expect(refusedOpens).toEqual([]);
        });

        // Continuation runs only in PostgreSQL.
        if (stateEngine === "postgres") {
          it("spawns the promised delegate once after a restart", async () => {
            await delegate();
            restart();
            await boot();
            expect(await records()).toMatchObject([{ status: "succeeded" }]);
            expect(world.spawns).toHaveLength(1);
            expect(refusedOpens).toEqual([]);
          });

          it("says the spawn was interrupted when the Gateway died between claim and spawn", async () => {
            await delegate();
            const reachedSpawn = new Promise<void>((resolve) => {
              world.beforeSpawn = () => {
                resolve();
                return new Promise(() => {});
              };
            });
            void dispatchDelegates();
            await reachedSpawn;
            await bootAfterCrash();
            expect(world.spawns).toEqual([]);
            expect(await records()).toMatchObject([
              { status: "failed", failureReason: "spawn-interrupted" },
            ]);
            expect(await notices()).toMatchObject([
              { text: expect.stringContaining(CONTINUATION_SPAWN_INTERRUPTED_NOTICE_TAG) },
            ]);
            expect(refusedOpens).toEqual([]);
          });

          it("keeps the one child when the Gateway died after its admission", async () => {
            world.afterSpawn = () => new Promise(() => {});
            await delegate();
            void dispatchDelegates();
            await vi.waitFor(async () =>
              expect(
                (
                  await getSubagentRunByChildSessionKey(
                    `agent:main:subagent:${(await records())[0]!.spawnAttempts[0]!.childRunId}`,
                  )
                )?.runId,
              ).toBeDefined(),
            );
            await bootAfterCrash();
            expect(await records()).toMatchObject([
              { status: "succeeded", handoff: { target: "subagent_runs" } },
            ]);
            expect(world.spawns).toHaveLength(1);
            expect(await notices()).toEqual([]);
            expect(refusedOpens).toEqual([]);
          });
        }

        it("spawns nothing for a session whose head moved before the spawn", async () => {
          world.beforeSpawn = async () => {
            await upsertSessionEntryCore(
              { agentId: "main", sessionKey },
              { sessionId: "successor", updatedAt: Date.now() },
            );
          };
          await delegate();
          expect(await dispatchDelegates()).toMatchObject({ dispatched: 0, rejected: 1 });
          expect(world.spawns).toEqual([]);
          expect(refusedOpens).toEqual([]);
        });

        it("returns to every known session, an unscoped one included", async () => {
          const unscoped = `legacy-${sequence}-${stateEngine}`;
          await upsertSessionEntryCore(
            { agentId: "main", sessionKey: unscoped },
            { sessionId: "legacy", updatedAt: Date.now() },
          );
          const returned = {
            cfg: getRuntimeConfig(),
            continuationEnabled: true,
            isContinuationChainDelegate: true,
            maxChainLength: 10,
            task: "report",
            taskLabel: "report",
            triggerMessage: "the report is done",
            childSessionKey: "agent:main:subagent:reporter",
            childAgentId: "main",
            childRunId: "reporter-run",
            targetRequesterSessionKey: sessionKey,
            silentAnnounce: true,
          };
          expect(
            await routeSubagentContinuationReturn({
              ...returned,
              announceId: `all-${sequence}`,
              continuationFanoutMode: "all",
            }),
          ).toEqual({ handled: true });
          expect(await notices()).toMatchObject([{ text: "the report is done" }]);
          await expect(
            resolveContinuationRecipientAgentIds(getRuntimeConfig(), [unscoped]),
          ).resolves.toEqual(new Map([[unscoped, "main"]]));
          expect(refusedOpens).toEqual([]);
        });
      });
    });
  }
});
