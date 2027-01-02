// A Gateway that dies while it starts a delegate released after a compaction, and the next start.
// It may or may not have a child by then, so the next Gateway starts none and says so once.
// These cases were in custody-conjecture.scenario.test.ts, which says what is real here.
import "../../test-utils/prepare-compiled-subprocesses.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The spawn owner is the boundary where "a child was started" is observable.
// mock-isolation: Spawn requests are recorded without starting real subagent runs.
vi.mock("../../agents/subagents/spawn/subagent-spawn.js", () => ({
  spawnSubagentDirect: (...args: unknown[]) => spawnSubagentDirectMock(...args),
}));
// The state-owner heartbeat checks renewal age with Date.now bound when it loads (a14127f681). Each
// simulated restart reloads it under this file's frozen fake clock while its worker beats on the
// real clock, so that age is meaningless here.
// mock-isolation: Keeps the real heartbeat worker, registration and verification; only the
// parent-side wall-clock age check is skipped.
vi.mock("../../infra/gateway-state-owner-heartbeat.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../infra/gateway-state-owner-heartbeat.js")>();
  return {
    ...actual,
    startGatewayStateOwnerHeartbeat: (
      ...args: Parameters<typeof actual.startGatewayStateOwnerHeartbeat>
    ) => ({ ...actual.startGatewayStateOwnerHeartbeat(...args), inspect: () => 60_000 }),
  };
});
// The reply owner is the boundary where "a continuation turn ran" is observable.
vi.mock("../reply/get-reply.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reply/get-reply.js")>()),
  getReplyFromConfig: (...args: unknown[]) => getReplyFromConfigMock(...args),
}));

import {
  noopTracer,
  resetContinuationTracer,
  setContinuationTracer,
} from "../../infra/continuation-tracer.js";
import { installDatabaseProcessRole } from "../../infra/database-engine/admission-scope.js";
import {
  continuationPairs,
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import {
  acceptSpawn,
  getReplyFromConfigMock,
  harnessFaults,
  releaseAndCrashInsideDrain,
  restartGateway,
  spawnedTasks,
  spawnSubagentDirectMock,
  START_MS,
  withPostgresGateway,
} from "./custody-conjecture.test-support.js";

installDatabaseProcessRole("gateway");

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  vi.setSystemTime(START_MS);
  spawnSubagentDirectMock.mockImplementation(acceptSpawn());
  getReplyFromConfigMock.mockImplementation(async () => ({ text: "continued" }));
});

afterEach(() => {
  spawnSubagentDirectMock.mockReset();
  getReplyFromConfigMock.mockReset();
  vi.useRealTimers();
});

afterAll(() => {
  expect(harnessFaults).toEqual([]);
});

describe.skipIf(!mixedAgentConnection)(
  "RFC §5.4.2 / §9.2.2 item 4: post-compaction release and queue insert",
  () => {
    for (const { stateEngine, agentEngine } of continuationPairs) {
      for (const form of ["tool", "token"] as const) {
        describe(`${stateEngine} state, ${agentEngine} agent`, () => {
          useMixedAgentPair(stateEngine, agentEngine);

          it(`[§5.4 re-home] ${form} form: redelivery after a crash inside the drain's spawn starts no second child and leaves exactly one interrupted notice (§5.4.4 post-compaction handoff)`, async () => {
            await withPostgresGateway(async (gateway) => {
              await releaseAndCrashInsideDrain(gateway, form);

              let restarted = await restartGateway();
              await restarted.runStartupRecovery();

              // C's drain redelivered the entry and spawned a second child.
              expect(spawnedTasks()).toHaveLength(1);
              const notices = await restarted.interruptedNotices();
              expect(notices).toHaveLength(1);
              expect(notices[0]).toContain("carry the working state");

              restarted = await restartGateway();
              await restarted.runStartupRecovery();
              expect(spawnedTasks()).toHaveLength(1);
              expect(await restarted.interruptedNotices()).toHaveLength(1);
            });
          });
        });

        describe(`${stateEngine} state, ${agentEngine} agent`, () => {
          useMixedAgentPair(stateEngine, agentEngine);

          it(`${form} form: a released delegate whose drain crashed is never silently dropped by a restart`, async () => {
            await withPostgresGateway(async (gateway) => {
              await releaseAndCrashInsideDrain(gateway, form);

              const restarted = await restartGateway();
              await restarted.runStartupRecovery();

              const replayed = spawnedTasks().length > 1;
              const reported = (await restarted.interruptedNotices()).length === 1;
              expect(replayed || reported).toBe(true);
            });
          });
        });
      }

      describe(`${stateEngine} state, ${agentEngine} agent`, () => {
        useMixedAgentPair(stateEngine, agentEngine);

        it("tool form: a released delegate fires once across a crash inside the drain's spawn and a restart (#1497)", async () => {
          // The tracer registry is process-wide, so it outlives the module graph a restart replaces.
          const fires: unknown[] = [];
          setContinuationTracer({
            startSpan: (name, options) => {
              if (name === "continuation.delegate.fire") {
                fires.push(options?.attributes?.["delegate.mode"]);
              }
              return noopTracer.startSpan(name, options);
            },
          });
          try {
            await withPostgresGateway(async (gateway) => {
              await releaseAndCrashInsideDrain(gateway, "tool");
              expect(fires).toEqual(["post-compaction"]);

              const restarted = await restartGateway();
              await restarted.runStartupRecovery();
              expect(spawnedTasks()).toHaveLength(1);
              expect(fires).toEqual(["post-compaction"]);
              // The next start did take the entry up; it reported it instead of starting it again.
              expect(await restarted.interruptedNotices()).toHaveLength(1);
            });
          } finally {
            resetContinuationTracer();
          }
        });
      });
    }
  },
);
