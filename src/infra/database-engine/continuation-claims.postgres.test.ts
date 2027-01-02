// A delegate whose dispatch stops between its claim and its outcome. The next dispatch of the same
// Gateway must run what was never spawned, never repeat what may have been, and leave alone what
// another dispatch is still working on. Custody is real on each engine; only the spawn is scripted.
import "../../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { threadId } from "node:worker_threads";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { coordinateSubagentContinuation } from "../../agents/subagent-announce.continuation.runtime.js";
import { createContinueDelegateTool } from "../../agents/tools/continue-delegate-tool.js";
import { resetContinuationCustodyProjection } from "../../auto-reply/continuation/custody/custody-projection.js";
import {
  hydrateContinuationCustody,
  listContinuationRecords,
} from "../../auto-reply/continuation/custody/custody-store.js";
import { holdDelegateClaims } from "../../auto-reply/continuation/delegate-claim-holds.js";
import {
  clearDelegateDispatchHedge,
  hasDelegateDispatchHedge,
} from "../../auto-reply/continuation/delegate-dispatch-hedge.js";
import { rearmPendingContinuationDelegates } from "../../auto-reply/continuation/delegate-dispatch-recovery.js";
import {
  dispatchToolDelegates,
  resetDelegateDispatchHedgesForTests,
} from "../../auto-reply/continuation/delegate-dispatch.js";
import { seedFinishedSubagentRun } from "../../auto-reply/continuation/delegate-dispatch.test-support.js";
import { consumePendingDelegates } from "../../auto-reply/continuation/delegate-store.js";
import { resetContinueDelegateTurnAdmissionForTests } from "../../auto-reply/continuation/delegate-turn-admission.js";
import { getRuntimeConfig } from "../../config/config.js";
import { readConfigFileSnapshot } from "../../config/io.js";
import { captureRuntimeConfigAsyncReader } from "../../config/io.runtime.js";
import {
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { publishSystemEventStoreConfig } from "../../config/sessions/session-store-path.js";
import { logGatewayStartup } from "../../gateway/server-startup-log.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { drainSystemEventEntries } from "../system-events.js";
import { installDatabaseProcessRole, withEngineStoreAdmission } from "./admission-scope.js";
import {
  mixedAgentConnection,
  mixedAgentPairs,
  useMixedAgentPair,
} from "./mixed-agent.conformance.test-support.js";

const NO_ANSWER = "the database does not answer";
const world = vi.hoisted(() => ({
  spawns: [] as string[],
  /** What the next spawn waits for, after it was asked for. */
  spawnGate: undefined as Promise<void> | undefined,
  spawnFails: false,
  failBeforeSpawn: 0,
  evidenceUnreadable: 0,
  failOutcome: 0,
  /** How many dispatches must reach a claim before the first is written. */
  claimBarrier: 0,
  claimWaiters: [] as Array<() => void>,
}));

// mock-isolation: No child runs; the test only counts what was asked for.
vi.mock("../../agents/subagents/spawn/subagent-spawn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/subagents/spawn/subagent-spawn.js")>()),
  spawnSubagentDirect: async (params: { task: string; continuationChildRunId?: string }) => {
    world.spawns.push(params.task);
    await world.spawnGate;
    if (world.spawnFails) {
      throw new Error("the spawn gave no answer");
    }
    const runId = params.continuationChildRunId!;
    return { status: "accepted", childSessionKey: `agent:main:subagent:${runId}`, runId };
  },
}));
// mock-isolation: The three places where the database stops answering; the rest is real.
vi.mock("../../auto-reply/continuation/delegate-spawn-authority.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../auto-reply/continuation/delegate-spawn-authority.js")
    >();
  return {
    ...actual,
    registerContinuationDelegateDispatchClaim: async (
      ...args: Parameters<typeof actual.registerContinuationDelegateDispatchClaim>
    ) => {
      if (world.failBeforeSpawn > 0 && args[0].delegate.task === "publish the notes") {
        world.failBeforeSpawn -= 1;
        throw new Error(NO_ANSWER);
      }
      return await actual.registerContinuationDelegateDispatchClaim(...args);
    },
  };
});
vi.mock(
  "../../auto-reply/continuation/delegate-dispatch-accepted-children.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../auto-reply/continuation/delegate-dispatch-accepted-children.js")
      >();
    return {
      ...actual,
      partitionDelegateClaimsByAdmission: async (
        params: Parameters<typeof actual.partitionDelegateClaimsByAdmission>[0],
      ) => {
        if (world.evidenceUnreadable > 0) {
          world.evidenceUnreadable -= 1;
          for (const delegate of params.claimed) {
            params.onUnavailable(delegate, new Error(NO_ANSWER));
          }
          return { accepted: [], interrupted: [], pending: [] };
        }
        return await actual.partitionDelegateClaimsByAdmission(params);
      },
    };
  },
);
vi.mock("../../auto-reply/continuation/delegate-spawn-interrupted.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../auto-reply/continuation/delegate-spawn-interrupted.js")
    >();
  return {
    ...actual,
    terminalizeInterruptedDelegateClaim: async (
      ...args: Parameters<typeof actual.terminalizeInterruptedDelegateClaim>
    ) => {
      if (world.failOutcome > 0) {
        world.failOutcome -= 1;
        throw new Error(NO_ANSWER);
      }
      return await actual.terminalizeInterruptedDelegateClaim(...args);
    },
  };
});
// mock-isolation: Only the order of two claims is chosen here; both are real.
vi.mock("../../auto-reply/continuation/delegate-flow-store.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../auto-reply/continuation/delegate-flow-store.js")>();
  return {
    ...actual,
    decodeDelegateFlow: async (...args: Parameters<typeof actual.decodeDelegateFlow>) => {
      const decoded = await actual.decodeDelegateFlow(...args);
      if (world.claimBarrier > 0) {
        await new Promise<void>((resolve) => {
          world.claimWaiters.push(resolve);
          if (world.claimWaiters.length >= world.claimBarrier) {
            world.claimBarrier = 0;
            for (const go of world.claimWaiters.splice(0)) {
              go();
            }
          }
        });
      }
      return decoded;
    },
  };
});
// mock-isolation: The same retry, without its 30 s.
vi.mock("../../auto-reply/continuation/delegate-dispatch-hedge.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../auto-reply/continuation/delegate-dispatch-hedge.js")
  >()),
  DELEGATE_DISPATCH_RETRY_MS: 500,
}));

expect(threadId).toBe(0);
installDatabaseProcessRole("gateway");

const RETRIED = { timeout: 8_000, interval: 100 };
let sequence = 0;

describe.skipIf(!mixedAgentConnection)("a claimed delegate whose dispatch stops", () => {
  for (const { stateEngine, agentEngine } of mixedAgentPairs) {
    describe(`${stateEngine} state, ${agentEngine} agent`, () => {
      useMixedAgentPair(stateEngine, agentEngine);
      let sessionKey = "";

      beforeAll(() => {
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
        setActivePluginRegistry(createEmptyPluginRegistry());
        const config = await captureRuntimeConfigAsyncReader()();
        publishSystemEventStoreConfig(config);
        setRuntimeConfigSnapshot(config);
        sessionKey = `agent:main:subagent:claims-${++sequence}`;
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey },
          { sessionId: `head-${sequence}`, lifecycleRevision: "first", updatedAt: Date.now() },
        );
        await hydrateContinuationCustody();
      });
      afterEach(() => {
        resetDelegateDispatchHedgesForTests();
        resetContinueDelegateTurnAdmissionForTests();
        resetContinuationCustodyProjection();
        drainSystemEventEntries(sessionKey);
        resetPluginRuntimeStateForTest();
        Object.assign(world, {
          spawns: [],
          spawnGate: undefined,
          spawnFails: false,
          failBeforeSpawn: 0,
          evidenceUnreadable: 0,
          failOutcome: 0,
          claimBarrier: 0,
          claimWaiters: [],
        });
      });

      const elect = () =>
        createContinueDelegateTool({
          agentSessionKey: sessionKey,
          runId: seedFinishedSubagentRun(sessionKey),
        }).execute("saved", { task: "publish the notes" });
      const dispatch = (extra: Partial<Parameters<typeof dispatchToolDelegates>[0]> = {}) =>
        dispatchToolDelegates({
          sessionKey,
          chainState: {
            currentChainCount: 0,
            chainStartedAt: Date.now(),
            accumulatedChainTokens: 0,
          },
          ctx: { sessionKey },
          maxChainLength: 10,
          ...extra,
        });
      const statuses = async () =>
        (await listContinuationRecords({ ownerSessionKey: sessionKey })).map(
          (record) => record.status,
        );
      const rested = () => sleep(1_200);

      it("runs it once when the dispatch fails before the spawn", async () => {
        await elect();
        world.failBeforeSpawn = 1;
        await expect(dispatch()).rejects.toThrow(NO_ANSWER);
        expect(world.spawns).toEqual([]);
        await vi.waitFor(async () => expect(await statuses()).toEqual(["succeeded"]), RETRIED);
        await rested();
        expect(world.spawns).toHaveLength(1);
      });

      it("runs it once when nothing says whether it was spawned before", async () => {
        await elect();
        world.evidenceUnreadable = 1;
        await dispatch();
        expect(world.spawns).toEqual([]);
        await vi.waitFor(async () => expect(await statuses()).toEqual(["succeeded"]), RETRIED);
        await rested();
        expect(world.spawns).toHaveLength(1);
      });

      it("ends it with a notice, not a second spawn, when it may have been spawned", async () => {
        await elect();
        world.spawnFails = true;
        world.failOutcome = 1;
        await expect(dispatch()).rejects.toThrow(NO_ANSWER);
        await vi.waitFor(async () => expect(await statuses()).toEqual(["failed"]), RETRIED);
        await rested();
        expect(world.spawns).toHaveLength(1);
      });

      it("is left alone by a recovery while its own dispatch goes on", async () => {
        let answer: (() => void) | undefined;
        world.spawnGate = new Promise((resolve) => {
          answer = resolve;
        });
        await elect();
        const live = dispatch();
        await vi.waitFor(() => expect(world.spawns).toHaveLength(1), RETRIED);
        await dispatch({
          recoverRunningDelegates: true,
          includeRunningUpdatedAtOrBefore: Date.now() + 1_000,
        });
        const during = await statuses();
        answer?.();
        await live;
        expect(during).toEqual(["running"]);
        expect(await statuses()).toEqual(["succeeded"]);
        expect(world.spawns).toHaveLength(1);
      });

      it("stays held when another dispatch reached for it too late and then fails", async () => {
        let answer: (() => void) | undefined;
        world.spawnGate = new Promise((resolve) => {
          answer = resolve;
        });
        await elect();
        // Both have read the queued row before either claims it; the dispatch goes first.
        world.claimBarrier = 2;
        const live = dispatch();
        await vi.waitFor(() => expect(world.claimWaiters).toHaveLength(1), RETRIED);
        const late = holdDelegateClaims();
        const taken = await consumePendingDelegates(sessionKey, { claims: late });
        await vi.waitFor(() => expect(world.spawns).toHaveLength(1), RETRIED);
        late.abandon();
        await dispatch({
          recoverRunningDelegates: true,
          includeRunningUpdatedAtOrBefore: Date.now() + 1_000,
        });
        const during = await statuses();
        answer?.();
        await live;
        expect(taken).toEqual([]);
        expect(during).toEqual(["running"]);
        expect(await statuses()).toEqual(["succeeded"]);
        expect(world.spawns).toHaveLength(1);
      });

      it("gets another look after a reset while its own dispatch goes on", async () => {
        let answer: (() => void) | undefined;
        world.spawnGate = new Promise((resolve) => {
          answer = resolve;
        });
        await elect();
        const live = dispatch();
        await vi.waitFor(() => expect(world.spawns).toHaveLength(1), RETRIED);
        clearDelegateDispatchHedge(sessionKey);
        await rearmPendingContinuationDelegates({
          sessionKey,
          storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
          entry: withEngineStoreAdmission(() => loadSessionEntry({ agentId: "main", sessionKey }))!,
        });
        const armed = hasDelegateDispatchHedge(sessionKey);
        answer?.();
        await live;
        expect(armed).toBe(true);
      });

      const completeHop = (childRunId: string) =>
        coordinateSubagentContinuation({
          cfg: getRuntimeConfig(),
          childSessionKey: sessionKey,
          childAgentId: "main",
          childRunId,
          targetRequesterSessionKey: "agent:main:main",
          targetRequesterAgentId: "main",
          task: "[continuation:chain-hop:1] prepare the notes",
          // The bracket puts the queue's own drain after the delegates claimed here.
          findings: "done\n[[CONTINUE_DELEGATE: send the summary]]",
          skipAnnounceDelivery: true,
          loadEntry: (key) =>
            withEngineStoreAdmission(() => loadSessionEntry({ agentId: "main", sessionKey: key })),
          invalidateSessionEntry: () => {},
        });

      if (stateEngine === "postgres" && agentEngine === "postgres") {
        it("runs a chain hop's delegate once when its completion fails before the spawn", async () => {
          const childRunId = seedFinishedSubagentRun(sessionKey, `child-${sequence}`);
          await createContinueDelegateTool({
            agentSessionKey: sessionKey,
            runId: childRunId,
          }).execute("saved", { task: "publish the notes" });
          world.failBeforeSpawn = 1;
          await expect(completeHop(childRunId)).rejects.toThrow(NO_ANSWER);
          await vi.waitFor(
            async () => expect(new Set(await statuses())).toEqual(new Set(["succeeded"])),
            RETRIED,
          );
          await rested();
          expect(world.spawns.filter((task) => task.includes("publish the notes"))).toHaveLength(1);
        });
      } else {
        it("leaves a chain hop's waiting delegate as it is, because continuation is off here", async () => {
          const childRunId = seedFinishedSubagentRun(sessionKey, `child-${sequence}`);
          await createContinueDelegateTool({
            agentSessionKey: sessionKey,
            runId: childRunId,
          }).execute("saved", { task: "publish the notes" });
          const readRows = () => listContinuationRecords({ ownerSessionKey: sessionKey });
          const before = await readRows();
          expect(before.map((record) => record.status)).toEqual(["queued"]);

          const config = getRuntimeConfig();
          expect(config.agents?.defaults?.continuation?.enabled).toBe(false);
          const log = { info: vi.fn(), warn: vi.fn() };
          await logGatewayStartup({
            cfg: config,
            activationSourceConfig: (await readConfigFileSnapshot()).sourceConfig,
            env: { PATH: "" },
            manifestRecords: [],
            loadedPluginIds: [],
            log,
            isNixMode: false,
          });
          expect(
            log.warn.mock.calls.filter(([line]) => String(line).startsWith("continuation:")),
          ).toEqual([
            [expect.stringContaining("it needs the state and agent stores in PostgreSQL")],
          ]);

          await completeHop(childRunId);
          await rested();
          expect(world.spawns).toEqual([]);
          expect(await readRows()).toEqual(before);
        });
      }
    });
  }
});
