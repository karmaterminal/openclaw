// Integration test pinning the runner-side `continuation.work` span emission
// contract.
//
// We install a recording tracer via `setContinuationTracer`, drive the
// runner with CONTINUE_WORK over multiple chain steps, and assert:
//   1. accepted WORK turn → exactly one `continuation.work` span, with
//      a UUID `chain.id` and clamped `chain.step.remaining`
//   2. the chain.id is stable across two consecutive accepted steps
//      (mint-at-0→1, reuse-for-step-2 contract)
//   3. crossing `maxChainLength` → cap-reject path → no new
//      `continuation.work` span emitted (rejected requests don't
//      advance the chain, so they MUST NOT emit `continuation.work`)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { abortEmbeddedAgentRun } from "../../agents/embedded-agent-runner/runs.js";
import { testing as embeddedRunTesting } from "../../agents/embedded-agent-runner/runs.test-support.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import {
  resetContinuationTracer,
  setContinuationTracer,
  type Span,
  type SpanAttributes,
  type SpanStatus,
  type StartSpanOptions,
  type Tracer,
} from "../../infra/continuation-tracer.js";
import { peekSystemEvents } from "../../infra/system-events.js";
import { clearMemoryPluginState } from "../../plugins/memory-state.js";
import { defaultRuntime } from "../../runtime.js";
import { testing as sessionControllerTesting } from "../../sessions/session-controller.test-support.js";
import { closeOpenClawAgentDatabasesForTestAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { updateContinuationRecords } from "../continuation/custody/custody-store.js";
import {
  listCustodyRecordsForTest,
  readCustodyRecordForTest,
  useContinuationCustodyTestState,
} from "../continuation/custody/custody.test-support.js";
import { resetDelegateDispatchHedgesForTests } from "../continuation/delegate-dispatch.js";
import { enqueuePendingDelegate } from "../continuation/delegate-store.js";
import { resetContinuationWorkDispatchForTests } from "../continuation/work-dispatch.js";
import { enqueuePendingWorkReplacing } from "../continuation/work-replacement-store.js";
import type { TemplateContext } from "../templating.js";
import { isContinuationChainPatch } from "./agent-runner-entry.test-support.js";
import type { FollowupRun, QueueSettings } from "./queue.js";
import { drainFormattedSystemEvents } from "./session-system-events.js";
import { createMockTypingController } from "./test-helpers.js";

const runEmbeddedAgentMock = vi.fn();
const runCliAgentMock = vi.fn();
const runWithModelFallbackMock = vi.fn();
const runtimeErrorMock = vi.fn();
const abortEmbeddedAgentRunMock = vi.fn();
const clearSessionQueuesMock = vi.fn();
const refreshQueuedFollowupSessionMock = vi.fn();
const compactState = vi.hoisted(() => ({
  compactEmbeddedAgentSessionMock: vi.fn(),
}));
const requestContinuationWakeMock = vi.hoisted(() => vi.fn());
const spawnSubagentDirectMock = vi.hoisted(() => vi.fn());
const patchSessionEntryMock = vi.hoisted(() => vi.fn());
const updateSessionEntryMock = vi.hoisted(() => vi.fn());
const loadSessionEntryMock = vi.hoisted(() => vi.fn());
// mock-isolation: Turns run through a scripted fallback runner; the real one reads auth profiles and calls providers.
vi.mock("../../agents/model-fallback-runner.js", () => ({
  runWithModelFallback: (params: {
    provider: string;
    model: string;
    runCandidate: (provider: string, model: string) => Promise<unknown>;
  }) => runWithModelFallbackMock(params),
}));

// mock-isolation: A scripted entry completes each run; the real entry loads the plugin runtime and agent harness.
vi.mock("../../agents/embedded-agent-runner/run-entry.js", async () => {
  const { createSuccessfulEmbeddedAgentEntryMock } =
    await import("./agent-runner-entry.test-support.js");
  return {
    runEmbeddedAgentEntry: createSuccessfulEmbeddedAgentEntryMock(() => runWithModelFallbackMock),
  };
});

// mock-isolation: Only the summary-error check is needed; the real module loads the harness registry and command queue.
vi.mock("../../agents/model-fallback-attempt.js", () => ({
  isFallbackSummaryError: (err: unknown) =>
    err instanceof Error &&
    err.name === "FallbackSummaryError" &&
    Array.isArray((err as { attempts?: unknown[] }).attempts),
}));

// mock-isolation: Auth is fixed to api-key, so no auth profile or env credential is read.
vi.mock("../../agents/model-auth.js", () => ({
  isMissingProviderAuthError: () => false,
  resolveModelAuthMode: () => "api-key",
}));

vi.mock("../../agents/live-model-switch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/live-model-switch.js")>();
  return {
    ...actual,
    consolidateLiveModelSwitchAfterRun: vi.fn(async () => {}),
  };
});

// mock-isolation: Embedded runs and compaction are scripted; abort still reaches the real run registry.
vi.mock("../../agents/embedded-agent.js", () => {
  return {
    runEmbeddedAgent: (params: unknown) => runEmbeddedAgentMock(params),
    compactEmbeddedAgentSession: (params: unknown) =>
      compactState.compactEmbeddedAgentSessionMock(params),
    queueEmbeddedAgentMessage: vi.fn().mockReturnValue(false),
    abortEmbeddedAgentRun: (sessionId: string) => {
      abortEmbeddedAgentRunMock(sessionId);
      return abortEmbeddedAgentRun(sessionId);
    },
  };
});

// mock-isolation: CLI agent runs are recorded without spawning a CLI process.
vi.mock("../../agents/cli-runner.js", () => ({
  runCliAgent: (...args: unknown[]) => runCliAgentMock(...args),
}));

// mock-isolation: Spawn requests are recorded without starting real subagent runs.
vi.mock("../../agents/subagents/spawn/subagent-spawn.js", () => ({
  SUBAGENT_SPAWN_MODES: ["run", "session"],
  SUBAGENT_SPAWN_SANDBOX_MODES: ["inherit", "require"],
  SUBAGENT_SPAWN_CONTEXT_MODES: ["isolated", "fork"],
  spawnSubagentDirect: (...args: unknown[]) => spawnSubagentDirectMock(...args),
}));

vi.mock("../../config/sessions/session-accessor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/sessions/session-accessor.js")>();
  return {
    ...actual,
    loadSessionEntry: (...args: Parameters<typeof actual.loadSessionEntry>) => {
      const implementation = loadSessionEntryMock.getMockImplementation();
      return implementation ? loadSessionEntryMock(...args) : actual.loadSessionEntry(...args);
    },
    patchSessionEntryCore: (...args: unknown[]) => patchSessionEntryMock(...args),
    // Final-delivery persistence now verifies the row it wrote, so this seam has
    // to behave like a real store instead of falling through to the unmocked one.
    updateSessionEntry: (...args: unknown[]) => updateSessionEntryMock(...args),
  };
});

vi.mock("../../config/sessions/session-accessor.sqlite-entry.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../config/sessions/session-accessor.sqlite-entry.js")>();
  const { createCurrentTestDatabaseEntry } = await import("./agent-runner-entry.test-support.js");
  const { projectSessionEntryPatch } =
    await import("../../config/sessions/session-entry-patch-operation.js");
  const loadCurrentEntry = (...args: unknown[]) => {
    const implementation = loadSessionEntryMock.getMockImplementation();
    const entry = implementation
      ? loadSessionEntryMock(...args)
      : { sessionId: "session", updatedAt: Date.now() };
    return createCurrentTestDatabaseEntry(entry);
  };
  return {
    ...actual,
    loadSessionEntryWithDatabase: loadCurrentEntry,
    // Final-delivery persistence moved to fixed operations (#167278); evaluate
    // them with the canonical reducer against the same in-memory row.
    applySessionEntryOperation: (
      scope: { sessionKey: string },
      operation: Parameters<typeof actual.applySessionEntryOperation>[1],
      options?: Parameters<typeof actual.applySessionEntryOperation>[2],
    ) =>
      updateSessionEntryMock(scope, (entry: SessionEntry) => {
        const next = projectSessionEntryPatch({
          existing: entry,
          writeBase: entry,
          sessionKey: scope.sessionKey,
          operation,
          replaceEntry: options?.replaceEntry,
          preserveActivity: options?.preserveActivity,
        });
        return next ? { ...next } : null;
      }),
    // Admission stays real: restart recovery acquires the session actor through its
    // database claim (#168607), and every store-backed turn here owns a real row.
  };
});

// mock-isolation: Runtime errors are captured, and exit never reaches process.exit.
vi.mock("../../runtime.js", () => ({
  defaultRuntime: {
    log: vi.fn(),
    error: (...args: unknown[]) => runtimeErrorMock(...args),
    exit: vi.fn(),
  },
}));

// mock-isolation: Continuation wakes are recorded without running the session-event handoff.
vi.mock("../continuation/continuation-wake.js", () => ({
  requestContinuationWake: (...args: unknown[]) => requestContinuationWakeMock(...args),
}));

// mock-isolation: Keep the process-wide followup queue and drain registry outside runner cases.
vi.mock("./queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./queue.js")>()),
  enqueueFollowupRun: vi.fn(),
  scheduleFollowupDrain: vi.fn(),
  clearSessionQueues: (...args: unknown[]) => clearSessionQueuesMock(...args),
  refreshQueuedFollowupSession: (...args: unknown[]) => refreshQueuedFollowupSessionMock(...args),
}));

// mock-isolation: Secret refs resolve to the given config; no Gateway or secret store is contacted.
vi.mock("../../cli/command-secret-gateway.js", () => ({
  resolveCommandSecretRefsViaGateway: async ({ config }: { config: unknown }) => ({
    resolvedConfig: config,
    diagnostics: [],
  }),
}));

// mock-isolation: Reasoning-tag providers are fixed here; the real check asks provider plugins.
vi.mock("../../utils/provider-utils.js", () => ({
  isReasoningTagProvider: (provider: string | undefined | null) =>
    provider === "google" || provider === "google-gemini-cli",
}));

const loadCronStoreMock = vi.fn();
// mock-isolation: Cron jobs come from the test; the real store reads the state database.
vi.mock("../../cron/store.js", () => ({
  loadCronStore: (...args: unknown[]) => loadCronStoreMock(...args),
  resolveCronStorePath: (storePath?: string) => storePath ?? "/tmp/openclaw-cron-store.json",
}));

// mock-isolation: No ACP sessions exist here; the process-wide ACP session manager is never created.
vi.mock("../../acp/control-plane/manager.js", () => ({
  getAcpSessionManager: () => ({
    resolveSession: () => ({ kind: "none" }),
    cancelSession: async () => {},
  }),
}));

// mock-isolation: An empty registry stands in; the real module registers process-wide maintenance and restores runs.
vi.mock("../../agents/subagents/registry/subagent-registry.js", () => ({
  getLatestSubagentRunByChildSessionKey: () => null,
  getSwarmRunByLaunchReplayKey: () => undefined,
  initSubagentRegistry: () => {},
  listSubagentRunsForController: () => [],
  markSubagentRunTerminated: () => 0,
}));

const staleRunningSnapshot = vi.hoisted(() => ({ active: false }));
// mock-isolation: While active, the batch's running-owner snapshot misses a wake that started after it.
vi.mock("../continuation/work-replacement-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../continuation/work-replacement-store.js")>();
  return {
    ...actual,
    listRunningContinuationWorkIds: async (sessionKey: string) =>
      staleRunningSnapshot.active ? [] : await actual.listRunningContinuationWorkIds(sessionKey),
  };
});

import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { runReplyAgent } from "./agent-runner-run.js";

type RunWithModelFallbackParams = {
  provider: string;
  model: string;
  runCandidate: (provider: string, model: string) => Promise<unknown>;
};

type RecordedSpan = {
  name: string;
  attributes: SpanAttributes;
  status: SpanStatus | undefined;
  ended: boolean;
};

function createRecordingTracer(): { tracer: Tracer; spans: RecordedSpan[] } {
  const spans: RecordedSpan[] = [];
  const tracer: Tracer = {
    startSpan(name: string, opts?: StartSpanOptions): Span {
      const rec: RecordedSpan = {
        name,
        attributes: { ...opts?.attributes },
        status: undefined,
        ended: false,
      };
      spans.push(rec);
      const span: Span = {
        setAttributes(attrs: SpanAttributes): void {
          Object.assign(rec.attributes, attrs);
        },
        setStatus(status: SpanStatus, _message?: string): void {
          rec.status = status;
        },
        recordException(_err: unknown): void {
          // not used by `continuation.work` accept path
        },
        end(): void {
          rec.ended = true;
        },
      };
      return span;
    },
  };
  return { tracer, spans };
}

let testStoreDir: string | undefined;

// Durable chain-state lands beside the store path; a per-test directory keeps
// runs hermetic instead of reusing agent databases left in the shared tmpdir.
function testStorePath(fileName: string): string {
  testStoreDir ??= fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-continuation-work-span-"));
  return path.join(testStoreDir, fileName);
}

useContinuationCustodyTestState();

beforeEach(() => {
  embeddedRunTesting.resetActiveEmbeddedRuns();
  sessionControllerTesting.resetSessionControllerForTest();
  runEmbeddedAgentMock.mockClear();
  runCliAgentMock.mockClear();
  runWithModelFallbackMock.mockClear();
  runtimeErrorMock.mockClear();
  abortEmbeddedAgentRunMock.mockClear();
  compactState.compactEmbeddedAgentSessionMock.mockReset();
  compactState.compactEmbeddedAgentSessionMock.mockResolvedValue({
    compacted: false,
    reason: "test-preflight-disabled",
  });
  clearSessionQueuesMock.mockReset();
  clearSessionQueuesMock.mockReturnValue({ followupCleared: 0, laneCleared: 0, keys: [] });
  refreshQueuedFollowupSessionMock.mockReset();
  refreshQueuedFollowupSessionMock.mockResolvedValue(undefined);
  loadCronStoreMock.mockClear();
  loadCronStoreMock.mockResolvedValue({ version: 1, jobs: [] });
  requestContinuationWakeMock.mockReset();
  spawnSubagentDirectMock.mockReset().mockResolvedValue({
    status: "accepted",
    childSessionKey: "agent:main:subagent:spawned",
    runId: "run-spawned",
  });
  patchSessionEntryMock
    .mockReset()
    .mockImplementation(
      async (
        _scope: unknown,
        update: (entry: SessionEntry) => Partial<SessionEntry> | null,
      ): Promise<SessionEntry | null> => {
        const entry = { sessionId: "session", updatedAt: Date.now() } satisfies SessionEntry;
        const patch = update(entry);
        return patch ? { ...entry, ...patch } : null;
      },
    );
  updateSessionEntryMock
    .mockReset()
    .mockImplementation(
      async (
        _scope: unknown,
        update: (entry: SessionEntry) => Partial<SessionEntry> | null,
      ): Promise<SessionEntry | null> => {
        const entry = { sessionId: "session", updatedAt: Date.now() } satisfies SessionEntry;
        const patch = update(entry);
        return patch ? { ...entry, ...patch } : null;
      },
    );
  loadSessionEntryMock.mockReset();
  runWithModelFallbackMock.mockImplementation(
    async ({ provider, model, runCandidate }: RunWithModelFallbackParams) => ({
      result: await runCandidate(provider, model),
      provider,
      model,
      attempts: [],
    }),
  );
});

afterEach(async () => {
  resetContinuationWorkDispatchForTests();
  staleRunningSnapshot.active = false;
  vi.useRealTimers();
  clearRuntimeConfigSnapshot();
  clearMemoryPluginState();
  sessionControllerTesting.resetSessionControllerForTest();
  embeddedRunTesting.resetActiveEmbeddedRuns();
  resetContinuationTracer();
  resetDelegateDispatchHedgesForTests();
  await closeOpenClawAgentDatabasesForTestAsync();
  if (testStoreDir) {
    fs.rmSync(testStoreDir, { recursive: true, force: true });
    testStoreDir = undefined;
  }
});

function createContinuationRun(params?: {
  sessionKey?: string;
  config?: Record<string, unknown>;
  sessionEntry?: SessionEntry;
}) {
  const sessionKey = params?.sessionKey ?? "continuation-work-span";
  const typing = createMockTypingController();
  const sessionCtx = {
    Provider: "discord",
    OriginatingTo: "channel:1",
    AccountId: "primary",
    MessageSid: "msg",
  } as unknown as TemplateContext;
  const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;
  const sessionEntry =
    params?.sessionEntry ??
    ({
      sessionId: "session",
      updatedAt: Date.now(),
    } satisfies SessionEntry);
  const followupRun = {
    prompt: "hello",
    summaryLine: "hello",
    enqueuedAt: Date.now(),
    run: {
      agentId: "main",
      sessionId: "session",
      sessionKey,
      messageProvider: "discord",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      config:
        params?.config ??
        ({
          agents: {
            defaults: {
              continuation: {
                enabled: true,
                minDelayMs: 0,
                maxDelayMs: 1_000,
                defaultDelayMs: 1_000,
                maxChainLength: 2,
              },
            },
          },
        } satisfies Record<string, unknown>),
      skillsSnapshot: {},
      provider: "anthropic",
      model: "claude",
      thinkingCatalog: [{ provider: "anthropic", id: "claude", input: ["text"] }],
      thinkLevel: "low",
      verboseLevel: "off",
      elevatedLevel: "off",
      bashElevated: {
        enabled: false,
        allowed: false,
        defaultLevel: "off",
      },
      timeoutMs: 1_000,
      blockReplyBreak: "message_end",
    },
  } as unknown as FollowupRun;

  return { sessionKey, sessionEntry, typing, sessionCtx, resolvedQueue, followupRun };
}

async function runWorkTurn(
  run: ReturnType<typeof createContinuationRun>,
  sessionStore: Record<string, SessionEntry>,
  _payloadText: string,
  isContinuationWake = false,
  storePath?: string,
): Promise<unknown> {
  setRuntimeConfigSnapshot(run.followupRun.run.config);
  if (storePath) {
    // Terminal accounting commits through the session actor, which owns the real row.
    await upsertSessionEntryCore({ storePath, sessionKey: run.sessionKey }, run.sessionEntry);
  }
  return runReplyAgent({
    commandBody: "hello",
    followupRun: run.followupRun,
    queueKey: run.sessionKey,
    resolvedQueue: run.resolvedQueue,
    shouldSteer: false,
    shouldFollowup: false,
    isActive: false,
    typing: run.typing,
    sessionCtx: run.sessionCtx,
    sessionEntry: run.sessionEntry,
    sessionStore,
    ...(storePath ? { storePath } : {}),
    sessionKey: run.sessionKey,
    defaultModel: "anthropic/claude-opus-4-6",
    resolvedVerboseLevel: "off",
    isNewSession: false,
    blockStreamingEnabled: false,
    resolvedBlockStreamingBreak: "message_end",
    shouldInjectGroupIntro: false,
    typingMode: "instant",
    isContinuationWake,
  });
}

// Seeds durable work, queued or already running (a wake in flight).
async function seedWork(sessionKey: string, running = false): Promise<void> {
  const now = Date.now();
  const seeded = await enqueuePendingWorkReplacing({
    work: {
      sessionKey,
      hop: 1,
      delayMs: 60_000,
      electedAt: now,
      dueAt: now + 60_000,
      maxChainLength: 2,
      reason: "seeded work",
      anchorFinalizedAt: now,
    },
    summary: "seeded work",
    maxPendingWork: Number.MAX_SAFE_INTEGER,
    replaceParkedWork: false,
    expectedRunningFlowIds: [],
  });
  const record = seeded.applied ? await readCustodyRecordForTest(seeded.work.flowId ?? "") : null;
  if (!record) {
    throw new Error("expected seeded continuation work");
  }
  if (running) {
    const patch = { status: "running" as const };
    const { recordId, revision: expectedRevision } = record;
    const update = await updateContinuationRecords(
      [{ recordId, ownerSessionKey: sessionKey, expectedRevision, patch }],
      { now },
    );
    expect(update.outcome).toBe("applied");
  }
}

// Tightens live continuation limits when the turn reserves chain state, so a cap refuses
// at scheduling, past the pre-turn cap check (which sends its own notice).
async function runElectionsRefusedAtScheduling(params: {
  sessionKey: string;
  limits?: { maxChainLength?: number; costCapTokens?: number; maxPendingWork?: number };
  reasons: string[];
  sessionEntry?: SessionEntry;
}) {
  const run = createContinuationRun({
    sessionKey: params.sessionKey,
    ...(params.sessionEntry ? { sessionEntry: params.sessionEntry } : {}),
  });
  loadSessionEntryMock.mockReturnValue(run.sessionEntry);
  let persistedEntry = run.sessionEntry;
  let tightened = false;
  patchSessionEntryMock.mockImplementation(
    async (
      _scope: unknown,
      update: (entry: SessionEntry) => Partial<SessionEntry> | null,
    ): Promise<SessionEntry | null> => {
      const patch = update(persistedEntry);
      if (!tightened && isContinuationChainPatch(patch)) {
        tightened = true;
        const config = run.followupRun.run.config;
        setRuntimeConfigSnapshot({
          ...config,
          agents: {
            ...config.agents,
            defaults: {
              ...config.agents?.defaults,
              continuation: { ...config.agents?.defaults?.continuation, ...params.limits },
            },
          },
        });
      }
      if (!patch) {
        return null;
      }
      persistedEntry = { ...persistedEntry, ...patch };
      return persistedEntry;
    },
  );
  runEmbeddedAgentMock.mockImplementationOnce(async (args: unknown) => {
    const options = args as {
      continueWorkOpts?: {
        requestContinuation?: (request: { reason: string; delaySeconds: number }) => void;
      };
    };
    for (const reason of params.reasons) {
      options.continueWorkOpts?.requestContinuation?.({ reason, delaySeconds: 1 });
    }
    return {
      payloads: [{ text: "Working on it" }],
      meta: { agentMeta: { usage: { input: 2, output: 3 } } },
    };
  });
  await runWorkTurn(
    run,
    { [run.sessionKey]: run.sessionEntry },
    "Working on it",
    params.sessionEntry !== undefined,
    testStorePath(`${params.sessionKey.replaceAll(":", "-")}.json`),
  );
  return {
    notices: peekSystemEvents(run.sessionKey).filter((text) => text.includes("not scheduled")),
    // The scheduler's own record of why each election was refused.
    refusals: vi
      .mocked(defaultRuntime.log)
      .mock.calls.map(([message]) => String(message))
      .filter((message) =>
        /^\[continuation:work-(rejected|replacement-not-committed)\]/.test(message),
      )
      .filter(
        (message) =>
          message.includes(` for ${run.sessionKey}:`) ||
          message.includes(`session=${run.sessionKey} `),
      ),
    custody: (await listCustodyRecordsForTest({ ownerSessionKey: run.sessionKey })).map(
      (record) => record.status,
    ),
  };
}

describe("runReplyAgent :: continuation.work span", () => {
  it("preserves child-token updates committed while a work reservation is active", async () => {
    vi.useFakeTimers();
    const chainId = "00000000-0000-4000-8000-000000000010";
    const run = createContinuationRun({
      sessionKey: "continuation-work-concurrent-token-accounting",
      sessionEntry: {
        sessionId: "session",
        updatedAt: Date.now(),
        continuationChainCount: 1,
        continuationChainStartedAt: 1,
        continuationChainTokens: 10,
        continuationChainId: chainId,
      },
    });
    loadSessionEntryMock.mockReturnValue(run.sessionEntry);
    let persistedEntry = run.sessionEntry;
    let continuationPersistenceCalls = 0;
    patchSessionEntryMock.mockImplementation(
      async (
        _scope: unknown,
        update: (entry: SessionEntry) => Partial<SessionEntry> | null,
      ): Promise<SessionEntry | null> => {
        let patch = update(persistedEntry);
        const continuationPatch = isContinuationChainPatch(patch);
        if (continuationPatch && continuationPersistenceCalls === 1) {
          persistedEntry = {
            ...persistedEntry,
            continuationChainTokens: (persistedEntry.continuationChainTokens ?? 0) + 7,
          };
          patch = update(persistedEntry);
        }
        if (continuationPatch) {
          continuationPersistenceCalls += 1;
        }
        if (!patch) {
          return null;
        }
        persistedEntry = { ...persistedEntry, ...patch };
        return persistedEntry;
      },
    );
    runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "Working on it\nCONTINUE_WORK:1" }],
      meta: { agentMeta: { usage: { input: 2, output: 3 } } },
    });
    const sessionStore = { [run.sessionKey]: run.sessionEntry };

    await runWorkTurn(
      run,
      sessionStore,
      "Working on it\nCONTINUE_WORK:1",
      true,
      testStorePath("openclaw-continuation-work-concurrent-token-accounting.json"),
    );

    expect(continuationPersistenceCalls).toBe(2);
    const storedEntry = sessionStore[run.sessionKey];
    expect(storedEntry).toBeDefined();
    if (!storedEntry) {
      throw new Error("expected persisted session entry");
    }
    expect(storedEntry.continuationChainCount).toBe(2);
    expect(storedEntry.continuationChainTokens).toBe(22);
    expect(storedEntry.continuationChainId).toBe(chainId);
    expect(await listCustodyRecordsForTest({ ownerSessionKey: run.sessionKey })).toHaveLength(1);
  });

  it("suppresses continue_work tool callbacks from incomplete non-replay-safe turns", async () => {
    vi.useFakeTimers();
    const { tracer, spans } = createRecordingTracer();
    setContinuationTracer(tracer);

    const run = createContinuationRun({
      sessionKey: "continuation-work-incomplete-replay-unsafe",
    });
    runEmbeddedAgentMock.mockImplementationOnce(async (args: unknown) => {
      const options = args as {
        continueWorkOpts?: {
          requestContinuation?: (request: { reason: string; delaySeconds: number }) => void;
        };
      };
      options.continueWorkOpts?.requestContinuation?.({
        reason: "tool requested more work before incomplete turn surfaced",
        delaySeconds: 1,
      });
      return {
        payloads: [{ text: "Agent couldn't generate a response.", isError: true }],
        meta: {
          agentMeta: { usage: { input: 2, output: 3 } },
          replayInvalid: true,
          livenessState: "blocked",
          error: {
            kind: "incomplete_turn",
            message: "Agent couldn't generate a response.",
            fallbackSafe: false,
          },
        },
      };
    });

    await runWorkTurn(
      run,
      { [run.sessionKey]: run.sessionEntry },
      "Agent couldn't generate a response.",
    );

    expect(spans.filter((s) => s.name === "continuation.work")).toHaveLength(0);
    expect(run.sessionEntry.continuationChainCount).toBeUndefined();
  });

  it("fails queued continue_delegate rows from incomplete non-replay-safe turns", async () => {
    vi.useFakeTimers();
    const { tracer, spans } = createRecordingTracer();
    setContinuationTracer(tracer);

    const run = createContinuationRun({
      sessionKey: "continuation-delegate-incomplete-replay-unsafe",
    });
    runEmbeddedAgentMock.mockImplementationOnce(async (args: unknown) => {
      const attempt = args as { runId: string; sessionId: string };
      await enqueuePendingDelegate(run.sessionKey, {
        task: "unsafe delegate",
        originRunId: attempt.runId,
      });
      return {
        payloads: [{ text: "Agent could not generate a response.", isError: true }],
        meta: {
          agentMeta: { usage: { input: 2, output: 3 } },
          replayInvalid: true,
          livenessState: "blocked",
          error: {
            kind: "incomplete_turn",
            message: "Agent could not generate a response.",
            fallbackSafe: false,
          },
        },
      };
    });

    await runWorkTurn(
      run,
      { [run.sessionKey]: run.sessionEntry },
      "Agent could not generate a response.",
    );

    expect(spans.filter((s) => s.name === "continuation.work")).toHaveLength(0);
    expect(spawnSubagentDirectMock).not.toHaveBeenCalled();
    expect(await listCustodyRecordsForTest({ ownerSessionKey: run.sessionKey })).toMatchObject([
      {
        kind: "delegate",
        status: "failed",
        phase: "Rejected replay-unsafe continuation delegate election",
        failureReason:
          "Continuation delegate election ignored because the enclosing turn was incomplete and replay-unsafe.",
      },
    ]);
  });

  it("still honors continue_work from incomplete replay-safe turns", async () => {
    vi.useFakeTimers();
    const { tracer, spans } = createRecordingTracer();
    setContinuationTracer(tracer);

    const run = createContinuationRun({
      sessionKey: "continuation-work-incomplete-replay-safe",
    });
    run.followupRun.run.modelSelectionLocked = true;
    runEmbeddedAgentMock.mockImplementationOnce(async (args: unknown) => {
      const options = args as {
        continueWorkOpts?: {
          requestContinuation?: (request: { reason: string; delaySeconds: number }) => void;
        };
      };
      options.continueWorkOpts?.requestContinuation?.({
        reason: "safe incomplete turn requested more work",
        delaySeconds: 1,
      });
      return {
        payloads: [{ text: "Agent could not generate a response yet.", isError: true }],
        meta: {
          agentMeta: { usage: { input: 2, output: 3 } },
          replayInvalid: false,
          livenessState: "blocked",
          error: {
            kind: "incomplete_turn",
            message: "Agent could not generate a response yet.",
            fallbackSafe: true,
          },
        },
      };
    });

    await runWorkTurn(
      run,
      { [run.sessionKey]: run.sessionEntry },
      "Agent could not generate a response yet.",
    );

    expect(runEmbeddedAgentMock).toHaveBeenCalledTimes(1);
    expect(spans.filter((s) => s.name === "continuation.work")).toHaveLength(1);
    expect(run.sessionEntry.continuationChainCount).toBe(1);
  });

  it("treats continue_work tool callbacks as accepted WORK signals", async () => {
    vi.useFakeTimers();
    const { tracer, spans } = createRecordingTracer();
    setContinuationTracer(tracer);

    const run = createContinuationRun({ sessionKey: "continuation-work-tool-callback" });
    runEmbeddedAgentMock.mockImplementationOnce(async (args: unknown) => {
      const options = args as {
        continueWorkOpts?: {
          requestContinuation?: (request: { reason: string; delaySeconds: number }) => void;
        };
      };
      options.continueWorkOpts?.requestContinuation?.({
        reason: "tool requested more work",
        delaySeconds: 1,
      });
      return {
        payloads: [{ text: "Working on it" }],
        meta: { agentMeta: { usage: { input: 2, output: 3 } } },
      };
    });

    await runWorkTurn(run, { [run.sessionKey]: run.sessionEntry }, "Working on it");

    const workSpans = spans.filter((s) => s.name === "continuation.work");
    expect(workSpans).toHaveLength(1);
    expect(workSpans[0]?.attributes["delay.ms"]).toBe(1_000);
    expect(workSpans[0]?.attributes["chain.step.remaining"]).toBe(1);
    expect(run.sessionEntry.continuationChainCount).toBe(1);
  });

  it("reuses chain.id across consecutive accepted steps (mint-at-0→1, reuse-for-step-2)", async () => {
    vi.useFakeTimers();
    const { tracer, spans } = createRecordingTracer();
    setContinuationTracer(tracer);

    // Pre-seed the session entry with an existing chain.id at
    // continuationChainCount=1, simulating a fresh chain that has
    // already taken its first step. This step arrives as a continuation
    // WAKE (work-wake) — a mid-chain step, NOT a fresh entry — so the
    // chain-break reset must NOT fire and the count carries forward.
    // The next accepted WORK should bump count to 2 and REUSE the same
    // chain.id (mint-or-reuse contract). chain.step.remaining =
    // max(0, maxChainLength=2 - 2) = 0.
    const seededChainId = "019dcf57-b536-77cc-834b-b803d9262032";
    const seededEntry: SessionEntry = {
      sessionId: "session",
      updatedAt: Date.now(),
      continuationChainCount: 1,
      continuationChainStartedAt: Date.now() - 10_000,
      continuationChainTokens: 100,
      continuationChainId: seededChainId,
    };
    const run = createContinuationRun({
      sessionKey: "continuation-work-span-stable",
      sessionEntry: seededEntry,
    });
    const sessionStore = { [run.sessionKey]: seededEntry };

    runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "Step two\nCONTINUE_WORK:1" }],
      meta: { agentMeta: { usage: { input: 1, output: 1 } } },
    });
    await runWorkTurn(run, sessionStore, "Step two\nCONTINUE_WORK:1", true);

    const workSpans = spans.filter((s) => s.name === "continuation.work");
    expect(workSpans).toHaveLength(1);

    const span = workSpans[0];
    if (!span) {
      throw new Error("expected a recorded continuation.work span");
    }
    // CRITICAL: chain.id MUST be the seeded value, not a freshly minted
    // UUID — proves mint-or-reuse picks the existing one.
    expect(span.attributes["chain.id"]).toBe(seededChainId);
    expect(span.attributes["chain.step.remaining"]).toBe(0);
  });

  it("does NOT emit `continuation.work` on the chain-cap reject path (rejected requests don't advance the chain)", async () => {
    vi.useFakeTimers();
    const { tracer, spans } = createRecordingTracer();
    setContinuationTracer(tracer);

    // Pre-seed at maxChainLength=2 — the next CONTINUE_WORK request
    // hits chain-cap reject and MUST NOT emit `continuation.work`. This is
    // a continuation WAKE (mid-runaway chain step), so the chain-break
    // reset must NOT fire: the runaway leash's whole job is to keep tripping
    // the cap as long as the chain advances without a fresh re-entry.
    const seededChainId = "019dcf57-aaaa-77cc-834b-b803d9262032";
    const seededEntry: SessionEntry = {
      sessionId: "session",
      updatedAt: Date.now(),
      continuationChainCount: 2, // already at maxChainLength
      continuationChainStartedAt: Date.now() - 20_000,
      continuationChainTokens: 200,
      continuationChainId: seededChainId,
    };
    const run = createContinuationRun({
      sessionKey: "continuation-work-span-cap",
      sessionEntry: seededEntry,
    });
    const sessionStore = { [run.sessionKey]: seededEntry };

    runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "Step 3 attempts\nCONTINUE_WORK:1" }],
      meta: { agentMeta: { usage: { input: 1, output: 1 } } },
    });
    await runWorkTurn(run, sessionStore, "Step 3 attempts\nCONTINUE_WORK:1", true);

    // No `continuation.work` span emitted — accept-only contract.
    const workSpans = spans.filter((s) => s.name === "continuation.work");
    expect(workSpans).toHaveLength(0);

    // The chain-cap reject branch emits exactly one `continuation.disabled`
    // span. Span carries `disabled.reason =
    // cap.chain` and `signal.kind = bracket-work` (CONTINUE_WORK signal).
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({
      name: "continuation.disabled",
      attributes: {
        "disabled.reason": "cap.chain",
        "signal.kind": "bracket-work",
        "continuation.disabled": true,
        "chain.id": seededChainId,
      },
    });
  });

  it("names the cost cap for a lone continue_work and queues it for deferred delivery on the next turn", async () => {
    vi.useFakeTimers();
    const sessionKey = "agent:main:continuation-work-lone-cost-capped";
    const result = await runElectionsRefusedAtScheduling({
      sessionKey,
      limits: { costCapTokens: 1 },
      reasons: ["lone election over the live cost cap"],
    });

    const notice = "[continuation] continue_work election was not scheduled (cost cap).";
    expect(result.refusals).toEqual([
      `[continuation:work-rejected] cost-capped for ${sessionKey}: 0/2`,
    ]);
    expect(result.custody).toEqual([]);
    expect(result.notices).toEqual([notice]);
    // Deferred delivery, not a wake proof: nothing was scheduled, so no wake follows. The
    // session's next admitted turn, if one happens, formats its input through this same path.
    const nextTurnInput = await drainFormattedSystemEvents({
      cfg: {},
      agentId: "main",
      sessionKey,
      isMainSession: false,
      isNewSession: false,
    });
    const timestamp = /^System: \[[^\]]+\] /;
    expect(nextTurnInput?.split("\n").map((line) => line.replace(timestamp, "System: "))).toEqual([
      `System: ${notice}`,
    ]);
    expect(peekSystemEvents(sessionKey)).toEqual([]);
  });

  it.each([
    { cap: "cost", continuationChainCount: 1, continuationChainTokens: 500_000 },
    { cap: "chain", continuationChainCount: 2, continuationChainTokens: 10 },
  ])(
    "names the $cap cap when the pre-turn check refuses a lone continue_work call",
    async ({ cap, continuationChainCount, continuationChainTokens }) => {
      vi.useFakeTimers();
      const sessionKey = `agent:main:continuation-work-pre-turn-${cap}-capped`;
      const result = await runElectionsRefusedAtScheduling({
        sessionKey,
        reasons: [`lone election at the ${cap} cap before scheduling`],
        sessionEntry: {
          sessionId: "session",
          updatedAt: Date.now(),
          continuationChainCount,
          continuationChainStartedAt: Date.now() - 10_000,
          continuationChainTokens,
          continuationChainId: "00000000-0000-4000-8000-000000015821",
        },
      });

      expect(result.refusals).toEqual([]);
      expect(result.custody).toEqual([]);
      expect(peekSystemEvents(sessionKey)).toEqual([
        `[continuation] continue_work election was not scheduled (${cap} cap).`,
      ]);
    },
  );

  it("tells the model which cap refused a lone continue_work: chain", async () => {
    vi.useFakeTimers();
    const sessionKey = "agent:main:continuation-work-lone-chain-capped";
    const result = await runElectionsRefusedAtScheduling({
      sessionKey,
      limits: { maxChainLength: 1 },
      reasons: ["lone election past the live chain cap"],
      sessionEntry: {
        sessionId: "session",
        updatedAt: Date.now(),
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
        continuationChainTokens: 10,
        continuationChainId: "00000000-0000-4000-8000-000000001582",
      },
    });

    expect(result.refusals).toEqual([
      `[continuation:work-rejected] chain-capped for ${sessionKey}: 1/1`,
    ]);
    expect(result.custody).toEqual([]);
    expect(result.notices).toEqual([
      "[continuation] continue_work election was not scheduled (chain cap).",
    ]);
  });

  it("tells the model which cap refused a lone continue_work: pending work", async () => {
    vi.useFakeTimers();
    const sessionKey = "agent:main:continuation-work-lone-pending-capped";
    await seedWork(sessionKey);
    const result = await runElectionsRefusedAtScheduling({
      sessionKey,
      limits: { maxPendingWork: 1 },
      reasons: ["lone election past the pending-work cap"],
    });

    expect(result.refusals).toEqual([]);
    expect(result.custody).toEqual(["queued"]);
    expect(result.notices).toEqual([
      "[continuation] continue_work election was not scheduled (pending-work cap).",
    ]);
  });

  it("sends no cap notice when a lone continue_work is refused by replacement, not a cap", async () => {
    vi.useFakeTimers();
    const sessionKey = "agent:main:continuation-work-lone-replacement-refused";
    await seedWork(sessionKey, true);
    // The wake started running after the batch read its running owners: running_owner, not a cap.
    staleRunningSnapshot.active = true;
    const result = await runElectionsRefusedAtScheduling({
      sessionKey,
      reasons: ["lone election behind a running owner"],
    });

    expect(result.refusals).toEqual([
      `[continuation:work-replacement-not-committed] session=${sessionKey} reason=running_owner`,
    ]);
    expect(result.custody).toEqual(["running"]);
    expect(result.notices).toEqual([]);
  });

  it("names the cap in the one notice when one of two continue_work elections is capped", async () => {
    vi.useFakeTimers();
    const sessionKey = "agent:main:continuation-work-batch-one-capped";
    const result = await runElectionsRefusedAtScheduling({
      sessionKey,
      limits: { maxChainLength: 1 },
      reasons: ["first election within the live chain cap", "second election past it"],
    });

    expect(result.refusals).toEqual([
      `[continuation:work-rejected] chain-capped for ${sessionKey}: 1/1`,
    ]);
    expect(result.custody).toEqual(["queued"]);
    expect(result.notices).toEqual([
      "[continuation] 1 of 2 continue_work elections were not scheduled (chain cap).",
    ]);
  });

  it("counts each cap in the one notice when two caps refuse a batch", async () => {
    vi.useFakeTimers();
    const sessionKey = "agent:main:continuation-work-batch-two-caps";
    const result = await runElectionsRefusedAtScheduling({
      sessionKey,
      limits: { costCapTokens: 1 },
      reasons: ["reserved election over the live cost cap", "election past the reservation"],
      sessionEntry: {
        sessionId: "session",
        updatedAt: Date.now(),
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
        continuationChainTokens: 10,
        continuationChainId: "00000000-0000-4000-8000-000000015820",
      },
    });

    expect(result.refusals).toEqual([
      `[continuation:work-rejected] cost-capped for ${sessionKey}: 1/2`,
    ]);
    expect(result.custody).toEqual([]);
    expect(result.notices).toEqual([
      "[continuation] 2 of 2 continue_work elections were not scheduled (cost cap: 1, chain cap: 1).",
    ]);
  });
});
