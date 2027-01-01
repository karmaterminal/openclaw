// A PostgreSQL server that stops answering while a session asks for another turn. The tools must say
// so instead of promising one, and what was saved before must still come exactly once.
import "../../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { threadId } from "node:worker_threads";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createContinueDelegateTool } from "../../agents/tools/continue-delegate-tool.js";
import { createContinueWorkTool } from "../../agents/tools/continue-work-tool.js";
import { resolveContinuationRuntimeConfig } from "../../auto-reply/continuation/config.js";
import { resetContinuationCustodyProjection } from "../../auto-reply/continuation/custody/custody-projection.js";
import {
  hydrateContinuationCustody,
  listContinuationRecords,
} from "../../auto-reply/continuation/custody/custody-store.js";
import {
  dispatchToolDelegates,
  resetDelegateDispatchHedgesForTests,
} from "../../auto-reply/continuation/delegate-dispatch.js";
import { resetContinueDelegateTurnAdmissionForTests } from "../../auto-reply/continuation/delegate-turn-admission.js";
import {
  resetContinuationWorkDispatchForTests,
  scheduleContinuationWork,
} from "../../auto-reply/continuation/work-dispatch.js";
import type { GetReplyOptions } from "../../auto-reply/get-reply-options.types.js";
import { captureRuntimeConfigAsyncReader } from "../../config/io.runtime.js";
import {
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { publishSystemEventStoreConfig } from "../../config/sessions/session-store-path.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { drainSystemEventEntries } from "../system-events.js";
import { installDatabaseProcessRole } from "./admission-scope.js";
import { mixedAgentConnection, useMixedAgentPair } from "./mixed-agent.conformance.test-support.js";
import { startPostgresOutageProxy } from "./postgres-outage.test-support.js";

const world = vi.hoisted(() => ({
  turns: [] as string[],
  spawns: [] as string[],
  afterClaim: undefined as (() => Promise<void>) | undefined,
}));

// mock-isolation: Only the moment the server goes away is chosen here; the read after it is real.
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
        const afterClaim = world.afterClaim;
        world.afterClaim = undefined;
        await afterClaim?.();
        return await actual.partitionDelegateClaimsByAdmission(params);
      },
    };
  },
);

vi.mock("../../agents/subagents/spawn/subagent-spawn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/subagents/spawn/subagent-spawn.js")>()),
  spawnSubagentDirect: async (params: { task: string; continuationChildRunId?: string }) => {
    world.spawns.push(params.task);
    const runId = params.continuationChildRunId!;
    return { status: "accepted", childSessionKey: `agent:main:subagent:${runId}`, runId };
  },
}));

vi.mock("../../auto-reply/reply/get-reply.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auto-reply/reply/get-reply.js")>()),
  getReplyFromConfig: async (ctx: { Body?: string }, opts?: GetReplyOptions) => {
    opts?.onPreparedAgentRunStart?.({ runId: opts.runId ?? "unnamed", transcriptStart: null });
    world.turns.push(ctx.Body ?? "");
    opts?.onAgentRunTerminalOutcome?.("completed");
    return { text: "continued" };
  },
}));

expect(threadId).toBe(0);
installDatabaseProcessRole("gateway");

/** The retries wait 30 s after a failure. */
const RETRIED = { timeout: 75_000, interval: 250 };

describe.skipIf(!mixedAgentConnection)("continuation while PostgreSQL does not answer", () => {
  let proxy: Awaited<ReturnType<typeof startPostgresOutageProxy>>;
  let sequence = 0;
  let sessionKey = "";
  beforeAll(async () => {
    proxy = await startPostgresOutageProxy(mixedAgentConnection!);
  });
  afterAll(async () => {
    await proxy.stop();
  });
  useMixedAgentPair("postgres", "postgres", () => proxy.connection);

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
    sessionKey = `agent:main:outage-${++sequence}`;
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      { sessionId: `head-${sequence}`, lifecycleRevision: "first", updatedAt: Date.now() },
    );
    await hydrateContinuationCustody();
  });
  afterEach(async () => {
    await proxy.restore();
    resetContinuationWorkDispatchForTests();
    resetDelegateDispatchHedgesForTests();
    resetContinueDelegateTurnAdmissionForTests();
    resetContinuationCustodyProjection();
    drainSystemEventEntries(sessionKey);
    resetPluginRuntimeStateForTest();
    world.turns.length = 0;
    world.spawns.length = 0;
    world.afterClaim = undefined;
  });

  const chainState = () => ({
    currentChainCount: 0,
    chainStartedAt: Date.now(),
    accumulatedChainTokens: 0,
  });
  const records = () => listContinuationRecords({ ownerSessionKey: sessionKey });

  it("continue_work fails plainly and is not requested, then works again", async () => {
    const requestContinuation = vi.fn(async () => {});
    const tool = createContinueWorkTool({ agentSessionKey: sessionKey, requestContinuation });
    const call = (id: string) => tool.execute(id, { reason: "send the weekly report" });
    await proxy.cut();
    await expect(call("during")).rejects.toThrow("continue_work was not scheduled");
    expect(requestContinuation).not.toHaveBeenCalled();
    await proxy.restore();
    expect((await call("after")).details).toMatchObject({ status: "scheduled" });
    expect(requestContinuation).toHaveBeenCalledOnce();
  });

  it.each(["normal", "post-compaction"])(
    "continue_delegate (%s) fails plainly and keeps its slot free, then works again",
    async (mode) => {
      const tool = createContinueDelegateTool({ agentSessionKey: sessionKey });
      const call = (id: string) => tool.execute(id, { task: "publish the notes", mode });
      await proxy.cut();
      await expect(call("during")).rejects.toThrow("could not be confirmed as saved");
      await proxy.restore();
      expect((await call("after")).details).toMatchObject({ delegatesThisTurn: 1 });
      expect(await records()).toHaveLength(1);
    },
  );

  it("runs saved work once when it comes due during the outage", { timeout: 120_000 }, async () => {
    expect(
      await scheduleContinuationWork({
        sessionKey,
        chainState: chainState(),
        // As the reply runner asks at the end of a turn for a sender without operator access.
        request: {
          reason: "send the weekly report",
          delaySeconds: 1,
          elector: { kind: "ordinary" },
        },
        config: resolveContinuationRuntimeConfig(),
      }),
    ).toMatchObject({ scheduled: true });
    await proxy.cut();
    await sleep(3_000);
    expect(world.turns).toEqual([]);
    await proxy.restore();
    await vi.waitFor(
      async () => expect(await records()).toMatchObject([{ status: "succeeded" }]),
      RETRIED,
    );
    expect(world.turns).toHaveLength(1);
  });

  it(
    "spawns a saved delegate once when its dispatch meets the outage",
    {
      timeout: 120_000,
    },
    async () => {
      await createContinueDelegateTool({ agentSessionKey: sessionKey }).execute("saved", {
        task: "publish the notes",
      });
      await proxy.cut();
      await expect(
        dispatchToolDelegates({
          sessionKey,
          chainState: chainState(),
          ctx: { sessionKey },
          maxChainLength: 10,
        }),
      ).rejects.toThrow();
      expect(world.spawns).toEqual([]);
      await proxy.restore();
      await vi.waitFor(() => expect(world.spawns).toHaveLength(1), RETRIED);
      await vi.waitFor(
        async () => expect(await records()).toMatchObject([{ status: "succeeded" }]),
        RETRIED,
      );
      expect(world.spawns).toHaveLength(1);
    },
  );

  it(
    "spawns a delegate once when the outage starts after its claim",
    { timeout: 120_000 },
    async () => {
      await createContinueDelegateTool({ agentSessionKey: sessionKey }).execute("saved", {
        task: "publish the notes",
      });
      world.afterClaim = () => proxy.cut();
      await expect(
        dispatchToolDelegates({
          sessionKey,
          chainState: chainState(),
          ctx: { sessionKey },
          maxChainLength: 10,
        }),
      ).rejects.toThrow();
      expect(world.spawns).toEqual([]);
      await proxy.restore();
      expect(await records()).toMatchObject([{ status: "running" }]);
      await vi.waitFor(
        async () => expect(await records()).toMatchObject([{ status: "succeeded" }]),
        RETRIED,
      );
      expect(world.spawns).toHaveLength(1);
    },
  );
});
