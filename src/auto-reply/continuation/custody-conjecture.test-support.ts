/**
 * The Gateway that the custody conjecture scenarios crash and start again, on either engine.
 * A test file mocks the spawn owner and the reply owner with the two mocks below.
 */
import fs from "node:fs";
import { expect, vi } from "vitest";
import { createLiveGatewayHolder } from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { captureContinuationQueueContext } from "./queue-context.js";

export const spawnSubagentDirectMock = vi.fn();
export const getReplyFromConfigMock = vi.fn();

export const OWNER = "agent:main:discord:channel:custody-conjecture";
export const OWNER_SESSION_ID = "custody-conjecture-owner-session";
export const INTERRUPTED_NOTICE = "[continuation:delegate-spawn-interrupted]";
export const START_MS = 1_800_000_000_000;
/** On SQLite nothing reads a config file, so this is installed as it is. */
const CONFIG = {
  agents: { defaults: { continuation: { enabled: true } } },
  tools: { sessions_spawn: { attachments: { enabled: true } } },
};

let usesPostgres = false;

export type Gateway = Awaited<ReturnType<typeof bootGateway>>;

/** Interrupted notices delivered into memory before a crash, keyed by identity. */
const deliveredNoticeLedger = new Map<string, string>();

function recordNotices(
  notices: Map<string, string>,
  events: ReadonlyArray<{ id?: string; text: string; ts: number; sessionDeliveryAckId?: string }>,
): void {
  for (const event of events) {
    if (event.text.includes(INTERRUPTED_NOTICE)) {
      notices.set(
        event.sessionDeliveryAckId ?? event.id ?? `${event.ts}:${event.text}`,
        event.text,
      );
    }
  }
}

/**
 * Harness failures (tripwire, a turn that never reaches the spawn owner). They
 * are recorded here as well as thrown, because an `it.fails` test would absorb
 * the throw; the green `afterAll` below fails the file if any occurred.
 */
export const harnessFaults: string[] = [];

export function harnessFault(message: string): Error {
  harnessFaults.push(message);
  return new Error(message);
}
export type DelegateForm = "tool" | "token";

async function bootGateway() {
  const [
    config,
    sessionPaths,
    accessor,
    delegateTool,
    workTool,
    compactionTool,
    custodyBoot,
    signal,
    schedule,
    controller,
    postCompaction,
    resetCleanup,
    replyRuns,
    deliveryStorage,
    sentinel,
    workerContext,
    systemEvents,
    runtimeConfig,
    ownerWrite,
    entryRead,
  ] = await Promise.all([
    import("../../config/config.js"),
    import("../../config/sessions.js"),
    import("../../config/sessions/session-accessor.js"),
    import("../../agents/tools/continue-delegate-tool.js"),
    import("../../agents/tools/continue-work-tool.js"),
    import("../../agents/tools/request-compaction-tool.js"),
    import("./custody-boot.js"),
    import("./signal.js"),
    import("../reply/agent-runner-continuation-schedule.js"),
    import("../reply/agent-runner-continuation.js"),
    import("../reply/post-compaction-delegate-dispatch.js"),
    import("../reply/session-reset-cleanup.js"),
    import("../../sessions/session-controller.js"),
    import("../../infra/session-delivery-queue-storage.js"),
    import("../../gateway/server-restart-sentinel.js"),
    import("../../state/openclaw-state-worker-context.js"),
    import("../../infra/system-events.js"),
    import("../../config/io.runtime.js"),
    import("../../config/sessions/session-metadata-write.async.js"),
    import("../../config/sessions/session-entry-read-writable.js"),
  ]);
  // On PostgreSQL the boot reads the file, and with it whether continuation runs at all.
  config.setRuntimeConfigSnapshot(
    usesPostgres ? await runtimeConfig.captureRuntimeConfigAsyncReader()() : (CONFIG as never),
  );
  const storePath = sessionPaths.resolveSessionStorePathCore(undefined, { agentId: "main" });
  const loadOwnerEntry = async () =>
    await entryRead.readSessionEntryInWorker({
      agentId: "main",
      hydrateSkillPromptRefs: false,
      readConsistency: "latest",
      sessionKey: OWNER,
      storePath,
    });

  /**
   * The continuation half of Gateway startup, in the order
   * `startPendingContinuationRecovery` (`server-runtime-services.ts`) runs it
   * with its boot-time cutoff: custody readiness, subagent registry activation
   * (this harness has no Gateway registry to activate), then custody recovery.
   */
  async function runContinuationRecovery(): Promise<void> {
    const armedAt = Date.now();
    await custodyBoot.runContinuationCustodyBoot({
      armedAt,
      resolveGatewayContext: createLiveGatewayHolder(),
      whenSubagentRegistryActivated: async () => {},
    });
  }

  async function pendingOwnerDeliveries() {
    return (
      await deliveryStorage.loadPendingSessionDeliveries(captureContinuationQueueContext())
    ).filter((entry) => entry.sessionKey === OWNER);
  }

  function followupRun(runId: string) {
    return {
      prompt: "",
      summaryLine: "custody conjecture turn",
      enqueuedAt: Date.now(),
      // As reply ingress decides it for a sender without operator access.
      workElector: { kind: "ordinary" },
      run: {
        agentId: "main",
        sessionId: OWNER_SESSION_ID,
        sessionKey: OWNER,
        runId,
        workspaceDir: process.cwd(),
        config: config.getRuntimeConfig(),
        provider: "openai",
        model: "gpt-5.6-luna",
        timeoutMs: 30_000,
        blockReplyBreak: "message_end",
        skipProviderRuntimeHints: true,
      },
    } as never;
  }

  return {
    storePath,
    async seedOwnerSession(): Promise<void> {
      await accessor.replaceSessionEntry({ storePath, sessionKey: OWNER }, {
        sessionKey: OWNER,
        sessionId: OWNER_SESSION_ID,
        lifecycleRevision: "owner-rev-1",
        updatedAt: Date.now(),
        status: "done",
      } as never);
      const owner = { type: "human" as const, id: "custody-conjecture-owner" };
      await ownerWrite.assignSessionOwnerInWorker(
        { agentId: "main", storePath, sessionKey: OWNER },
        {
          owner,
          assignedBy: owner,
          expectedSessionId: OWNER_SESSION_ID,
        },
      );
    },
    delegateTool(runId: string) {
      return delegateTool.createContinueDelegateTool({ agentSessionKey: OWNER, runId });
    },
    workTool(requests: Array<{ reason: string; delaySeconds: number }>) {
      return workTool.createContinueWorkTool({
        agentSessionKey: OWNER,
        requestContinuation: (request) => {
          requests.push(request);
        },
      });
    },
    compactionTool(triggerCompaction: () => Promise<{ ok: boolean; compacted: boolean }>) {
      return compactionTool.createRequestCompactionTool({
        agentSessionKey: OWNER,
        sessionId: OWNER_SESSION_ID,
        ownerAgentId: "main",
        getContextUsage: () => 0.95,
        triggerCompaction,
      });
    },
    /**
     * The agent runner's post-turn continuation seam: extract the response
     * token (or the turn's continue_work tool requests), admit it, and
     * dispatch any queued delegates, exactly as `completeReplyAgentRun` does.
     */
    async completeTurn(params: {
      runId: string;
      finalText: string;
      continueWorkRequests?: Array<{ reason: string; delaySeconds: number }>;
    }): Promise<void> {
      const requests = params.continueWorkRequests ?? [];
      const extraction = signal.extractContinuationSignal({
        payloads: [{ text: params.finalText }],
        ...(requests[0] ? { continueWorkRequest: requests[0] } : {}),
        enabled: true,
        sessionKey: OWNER,
      });
      let activeEntry = await loadOwnerEntry();
      const continuation = controller.createReplyContinuationController({
        cfg: config.getRuntimeConfig(),
        sessionKey: OWNER,
        storePath,
        isContinuationWake: false,
        activeSessionStore: undefined,
        getActiveSessionEntry: () => activeEntry,
        setActiveSessionEntry: (entry) => {
          activeEntry = entry;
        },
      });
      await schedule.scheduleReplyContinuation({
        cfg: config.getRuntimeConfig(),
        sessionKey: OWNER,
        followupRun: followupRun(params.runId),
        runId: params.runId,
        usage: { input: 1, output: 1 },
        effectiveContinuationSignal: extraction.signal,
        continuationExtractionFromBracket: extraction.fromBracket,
        effectiveContinueWorkRequests: requests,
        continuationWorkReason: extraction.workReason,
        internalBracketTraceparent: undefined,
        continuation,
        getActiveSessionEntry: () => activeEntry,
      });
    },
    /** Compaction release, as the agent runner calls it after an auto-compaction. */
    async releaseAfterCompaction(runId: string): Promise<void> {
      await postCompaction.dispatchPostCompactionDelegates({
        cfg: config.getRuntimeConfig(),
        compactionCount: 1,
        followupRun: followupRun(runId),
        postCompactionDelegatesToPreserve: [],
        sessionEntry: await loadOwnerEntry(),
        sessionKey: OWNER,
        storePath,
      });
    },
    /** Hold the owner's reply lane, as an in-flight agent turn does. */
    beginOwnerReplyRun() {
      return replyRuns.createReplyOperation({
        sessionKey: OWNER,
        sessionId: OWNER_SESSION_ID,
        agentId: "main",
        resetTriggered: false,
      });
    },
    // Awaited through Promise.resolve so the test stays valid if reset becomes
    // asynchronous with the custody store's worker APIs (§5.4.3).
    async resetOwnerSession(reason: "reset" | "delete" = "reset"): Promise<void> {
      await Promise.resolve(
        resetCleanup.clearSessionResetRuntimeState([OWNER], {
          agentId: "main",
          sessionKey: OWNER,
          assertCurrent: () => {},
          reason,
        }),
      );
      if (reason === "reset") {
        await accessor.replaceSessionEntry({ storePath, sessionKey: OWNER }, {
          sessionKey: OWNER,
          sessionId: `${OWNER_SESSION_ID}-reset-${Date.now()}`,
          lifecycleRevision: `rev-reset-${Date.now()}`,
          updatedAt: Date.now(),
          status: "done",
        } as never);
      }
    },
    /**
     * Gateway startup: session-delivery recovery (scheduled at +1250 ms), then
     * continuation recovery (+1400 ms) in `server-runtime-services.ts` order.
     */
    async runStartupRecovery(): Promise<void> {
      await sentinel.recoverPendingProducedSessionDeliveries({
        deps: {} as never,
        queueContext: workerContext.captureOpenClawStateWorkerContext(),
        log: { info: () => {}, warn: () => {}, error: () => {} },
        maxEnqueuedAt: Date.now(),
      });
      await runContinuationRecovery();
    },
    runContinuationRecovery,
    pendingOwnerDeliveries,
    /**
     * Interrupted-spawn notices the owner has been given, by identity. A notice
     * counts once whether it is still a pending durable row, was delivered into
     * the in-memory queue (keyed by the row it acks), or was delivered before an
     * earlier crash; two distinct notices always count twice.
     */
    async interruptedNotices(): Promise<string[]> {
      const notices = new Map(deliveredNoticeLedger);
      recordNotices(notices, systemEvents.peekSystemEventEntries(OWNER));
      for (const entry of await pendingOwnerDeliveries()) {
        if (entry.kind === "systemEvent" && entry.text.includes(INTERRUPTED_NOTICE)) {
          notices.set(entry.id, entry.text);
        }
      }
      return [...notices.values()];
    },
  };
}

/**
 * Drop everything a Gateway process holds in memory.
 *
 * A killed process cannot react to anything, so the dying graph's continuation
 * machinery (idle-retry waiters, work and hedge timers, dispatch claims) is
 * stopped first; otherwise its reply-run-ended waiter would wake on the reply
 * run eviction below and drive work from beyond the grave. The rest of
 * continuation's state is module-local and goes with the module graph. The
 * process-wide singletons a new process would not inherit are the Gateway
 * lifecycle generation (its rotation aborts prior-lifecycle reply runs), the
 * session controllers those runs stay registered in until their producers
 * settle (#175837), and the in-memory event queue.
 */
async function discardProcessState(): Promise<void> {
  const [continuationRuntime, delegateDispatch, agentEvents, systemEvents, sessionControllers] =
    await Promise.all([
      import("../../plugin-sdk/continuation-test-runtime.js"),
      import("./delegate-dispatch.js"),
      import("../../infra/agent-events.js"),
      import("../../infra/system-events.js"),
      import("../../sessions/session-controller.test-support.js"),
    ]);
  continuationRuntime.resetContinuationWorkDispatchForTests();
  continuationRuntime.resetContinueDelegateTurnAdmissionForTests();
  delegateDispatch.resetDelegateDispatchHedgesForTests();
  agentEvents.rotateAgentEventLifecycleGeneration();
  sessionControllers.testing.resetSessionControllerForTest();
  recordNotices(deliveredNoticeLedger, systemEvents.drainSystemEventEntries(OWNER));
  vi.resetModules();
}

function boundaryCallCounts() {
  return {
    spawns: spawnSubagentDirectMock.mock.calls.length,
    turns: getReplyFromConfigMock.mock.calls.length,
  };
}

/** A crash: discard process state and boot a fresh module graph over the same state dir. */
export async function restartGateway(): Promise<Gateway> {
  const beforeCrash = boundaryCallCounts();
  await discardProcessState();
  const gateway = await bootGateway();
  // Anything the dead graph does after the crash would be a harness leak.
  const afterBoot = boundaryCallCounts();
  if (afterBoot.spawns !== beforeCrash.spawns || afterBoot.turns !== beforeCrash.turns) {
    throw harnessFault(
      `the crashed module graph acted after the crash: ${JSON.stringify({ beforeCrash, afterBoot })}`,
    );
  }
  return gateway;
}

export async function withGateway(run: (gateway: Gateway, stateDir: string) => Promise<void>) {
  await withOpenClawTestState(
    { layout: "state-only", prefix: "openclaw-continuation-custody-conjecture-" },
    async (state) => {
      await discardProcessState();
      deliveredNoticeLedger.clear();
      const gateway = await bootGateway();
      await gateway.seedOwnerSession();
      await run(gateway, state.stateDir);
    },
  );
}

/** The same Gateway on a state directory whose config file names its stores. */
export async function withPostgresGateway(run: (gateway: Gateway) => Promise<void>) {
  usesPostgres = true;
  try {
    const configPath = process.env.OPENCLAW_CONFIG_PATH!;
    const stores = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(configPath, JSON.stringify({ ...stores, ...CONFIG }));
    await discardProcessState();
    deliveredNoticeLedger.clear();
    const gateway = await bootGateway();
    await gateway.seedOwnerSession();
    await run(gateway);
  } finally {
    usesPostgres = false;
  }
}

export function acceptSpawn() {
  let children = 0;
  return async () => {
    children += 1;
    return {
      status: "accepted" as const,
      childSessionKey: `agent:main:subagent:custody-child-${children}`,
      runId: `custody-child-run-${children}`,
    };
  };
}

/**
 * A spawn the process never returns from: the crash lands inside the spawn
 * owner, after continuation claimed the delegate. Whether the Gateway had
 * accepted the child (§5.4.4 boundary 3) or not (boundary 2) is invisible to
 * continuation at recovery, which is why Q3 treats both the same way.
 */
export function crashInsideSpawn() {
  let entered!: () => void;
  const spawnEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const hang = async () => {
    entered();
    return await new Promise<never>(() => {});
  };
  return { spawnEntered, hang };
}

export function spawnedTasks(): string[] {
  return spawnSubagentDirectMock.mock.calls.map(([params]) => (params as { task: string }).task);
}

export async function electDelegate(
  gateway: Gateway,
  form: DelegateForm,
  params: {
    runId: string;
    task: string;
    delaySeconds: number;
    mode?: string;
    /** Tool form only: the token grammar carries no attachments (§9.2 attachment-free policy). */
    attachmentCanary?: string;
  },
): Promise<void> {
  if (form === "tool") {
    await gateway.delegateTool(params.runId).execute(`${params.runId}-call`, {
      task: params.task,
      delaySeconds: params.delaySeconds,
      ...(params.mode ? { mode: params.mode } : {}),
      ...(params.attachmentCanary
        ? {
            attachments: [
              { name: "notes.txt", content: params.attachmentCanary, encoding: "utf8" },
            ],
          }
        : {}),
    });
    await gateway.completeTurn({ runId: params.runId, finalText: "turn done" });
    return;
  }
  const delay = params.delaySeconds > 0 ? ` +${params.delaySeconds}s` : "";
  const mode = params.mode ? ` | ${params.mode}` : "";
  await gateway.completeTurn({
    runId: params.runId,
    finalText: `turn done\n[[CONTINUE_DELEGATE: ${params.task}${delay}${mode}]]`,
  });
}

export async function releaseAndCrashInsideDrain(gateway: Gateway, form: DelegateForm) {
  await electDelegate(gateway, form, {
    runId: `staged-${form}`,
    task: "carry the working state",
    delaySeconds: 0,
    mode: "post-compaction",
  });
  expect(spawnedTasks()).toEqual([]);
  const crash = crashInsideSpawn();
  spawnSubagentDirectMock.mockImplementationOnce(crash.hang);
  await gateway.releaseAfterCompaction(`compaction-${form}`);
  await crash.spawnEntered;
}
