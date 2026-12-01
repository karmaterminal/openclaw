import fs from "node:fs/promises";
import path from "node:path";
// Tests continuation-owned run-reply-agent behaviors (silent continuation replies, post-compaction notices).
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { describe, expect, it, vi } from "vitest";
import {
  runFallbackModelAttempt,
  runInitialModelFallbackAttempt,
  type TestModelFallbackRunnerParams,
} from "../../agents/test-helpers/model-fallback-runner.test-support.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import { peekSystemEvents } from "../../infra/system-events.js";
import {
  custodyStateForTest,
  listCustodyRecordsForTest,
  useContinuationCustodyTestState,
} from "../continuation/custody/custody.test-support.js";
import {
  rootDir,
  runEmbeddedAgentMock,
  runWithModelFallbackMock,
  setupAgentRunnerTestHooks,
  storedSession,
  tempDirs,
} from "./agent-runner.misc.runreplyagent.test-support.js";
import { createBaseRun } from "./agent-runner.runreplyagent.test-support.js";
import { scheduleFollowupDrain } from "./queue.js";
import type { SessionEventExecution } from "./session-event-contract.js";

const requireRecord = createRequireRecord("record", "expected-label-object");

// Hoist mocks before static dependencies, mirroring agent-runner.misc.runreplyagent.test.ts.
await vi.hoisted(async () => {
  await import("./agent-runner.misc.runreplyagent.test-support.js");
});

setupAgentRunnerTestHooks();

describe("runReplyAgent auto-compaction token update", () => {
  async function runEmptyDirectReply(
    agentResult: Record<string, unknown>,
    options?: {
      agentEvents?: Array<{ stream: string; data: Record<string, unknown> }>;
      config?: OpenClawConfig;
      internalEventExecution?: SessionEventExecution;
      onBlockReply?: (payload: unknown) => Promise<void> | void;
      reasoningPayloadsEnabled?: boolean;
      onAgentRunTerminalOutcome?: (outcome: "completed" | "failed") => void;
    },
  ) {
    const sessionKey = "main";
    const sessionEntry = {
      sessionId: "session",
      updatedAt: Date.now(),
      totalTokens: 50_000,
    };
    const resultMeta = requireRecord(agentResult.meta, "agent result meta");
    const agentMeta = requireRecord(resultMeta.agentMeta, "agent result agent meta");
    runEmbeddedAgentMock.mockImplementationOnce(async (params) => {
      const onAgentEvent = requireRecord(params, "embedded agent params").onAgentEvent;
      if (typeof onAgentEvent === "function") {
        for (const event of options?.agentEvents ?? []) {
          await onAgentEvent(event);
        }
      }
      return {
        payloads: [],
        ...agentResult,
        meta: {
          ...resultMeta,
          agentMeta: {
            provider: "anthropic",
            model: "claude",
            ...agentMeta,
          },
          finalAssistantVisibleText: "",
        },
      };
    });

    if (options?.config) {
      setRuntimeConfigSnapshot(options.config);
    }
    return createBaseRun({
      run: {
        agentId: "main",
        agentDir: path.join(rootDir, "agent"),
        config: options?.config ?? {},
        reasoningLevel: "on",
        ...(options?.internalEventExecution
          ? { internalEventExecution: options.internalEventExecution }
          : {}),
      },
      reply: {
        opts:
          options?.onBlockReply ||
          options?.reasoningPayloadsEnabled ||
          options?.onAgentRunTerminalOutcome
            ? {
                ...(options.onBlockReply ? { onBlockReply: options.onBlockReply } : {}),
                ...(options.reasoningPayloadsEnabled ? { reasoningPayloadsEnabled: true } : {}),
                ...(options.onAgentRunTerminalOutcome
                  ? { onAgentRunTerminalOutcome: options.onAgentRunTerminalOutcome }
                  : {}),
              }
            : undefined,
        sessionEntry,
        sessionStore: { [sessionKey]: sessionEntry },
        sessionKey,
      },
    }).run();
  }

  it("keeps continuation-only direct replies silent", async () => {
    const result = await runEmptyDirectReply(
      {
        payloads: [],
        meta: { agentMeta: {}, finalAssistantRawText: "CONTINUE_WORK:5" },
      },
      {
        config: {
          agents: {
            defaults: {
              continuation: { enabled: true },
            },
          },
        },
      },
    );

    expect(result).toBeUndefined();
  });

  // Upstream retired heartbeat turns (#180192, #180563). A continuation wake is a session-event
  // turn, so the empty-reply silence it relies on belongs to event turns.
  const eventExecution = (): SessionEventExecution => ({
    onStarted: () => {},
    onTerminal: () => {},
  });

  it("keeps an empty event-turn reply silent", async () => {
    const result = await runEmptyDirectReply(
      { meta: { agentMeta: {} } },
      { internalEventExecution: eventExecution(), reasoningPayloadsEnabled: true },
    );

    expect(result).toBeUndefined();
  });

  it("keeps an empty transport-silent (deliver: false) event-turn reply silent", async () => {
    const result = await runEmptyDirectReply(
      { meta: { agentMeta: {} } },
      {
        internalEventExecution: { ...eventExecution(), deliver: false },
        reasoningPayloadsEnabled: true,
      },
    );

    expect(result).toBeUndefined();
  });

  it("still tells an ordinary user turn with an empty reply that no answer was returned", async () => {
    const result = await runEmptyDirectReply(
      { meta: { agentMeta: {} } },
      { reasoningPayloadsEnabled: true },
    );

    expect(result).toMatchObject({
      isStatusNotice: true,
      text: "No answer was returned. Ask again if you still need one.",
    });
  });

  it("loads post-compaction context before starting a queued followup drain", async () => {
    const workspaceDir = tempDirs.make("openclaw-post-compaction-queued-followup-");
    await fs.writeFile(
      path.join(workspaceDir, "AGENTS.md"),
      "## Session Startup\nRead the queued workspace startup file.\n\n## Red Lines\nNever skip startup context after compaction.\n",
      "utf-8",
    );
    const sessionKey = "main";
    const sessionEntry = { sessionId: "session", updatedAt: Date.now(), totalTokens: 50_000 };
    runEmbeddedAgentMock.mockImplementationOnce(async (params) => {
      const onAgentEvent = requireRecord(params, "embedded agent params").onAgentEvent;
      if (typeof onAgentEvent === "function") {
        await onAgentEvent({ stream: "compaction", data: { phase: "start" } });
        await onAgentEvent({ stream: "compaction", data: { phase: "end", completed: true } });
      }
      return { payloads: [{ text: "ok" }], meta: { agentMeta: {} } };
    });

    vi.mocked(scheduleFollowupDrain).mockImplementation((key) => {
      const events = peekSystemEvents(resolveSystemEventQueueKey(key, "main"));
      expect(events).toHaveLength(2);
      expect(events[0]).toContain("Read the queued workspace startup file.");
      expect(events[0]).toContain("Never skip startup context after compaction.");
      expect(events[1]).toContain("[system:post-compaction] Session compacted");
      expect(events[1]).toContain("Queued 0 post-compaction delegate(s)");
    });

    await createBaseRun({
      run: {
        agentId: "main",
        agentDir: path.join(rootDir, "agent"),
        workspaceDir,
        reasoningLevel: "on",
        config: {
          agents: {
            defaults: {
              compaction: { postCompactionSections: ["Session Startup", "Red Lines"] },
            },
          },
        },
      },
      reply: {
        sessionEntry,
        sessionStore: { [sessionKey]: sessionEntry },
        sessionKey,
      },
    }).run();

    expect(scheduleFollowupDrain).toHaveBeenCalledTimes(1);
  });
});

// PR-NOTES F3: the post-compaction refresh is driven by the current turn's
// contextManagement.lastTurnCompactions. The aggregate agentMeta.compactionCount is a
// diagnostic fallback only when the turn did not finish (incomplete or timed out).
describe("runReplyAgent operational compaction count", () => {
  it.each([
    {
      name: "a completed turn reporting only the aggregate agentMeta.compactionCount",
      meta: { agentMeta: { compactionCount: 1 } },
      refreshed: false,
    },
    {
      name: "a completed turn reporting current-turn lastTurnCompactions",
      meta: { agentMeta: { compactionCount: 0 }, contextManagement: { lastTurnCompactions: 1 } },
      refreshed: true,
    },
    {
      name: "a timed-out turn falling back to the aggregate count",
      meta: { agentMeta: { compactionCount: 1 }, timeoutPhase: "provider" },
      refreshed: true,
    },
    {
      name: "an incomplete turn falling back to the aggregate count",
      meta: {
        agentMeta: { compactionCount: 1 },
        error: { kind: "incomplete_turn", message: "incomplete" },
      },
      refreshed: true,
    },
  ])("refreshes post-compaction context for $name: $refreshed", async (scenario) => {
    const workspaceDir = tempDirs.make("openclaw-operational-compaction-workspace-");
    await fs.writeFile(
      path.join(workspaceDir, "AGENTS.md"),
      "## Session Startup\nRead the operational startup file.\n",
      "utf-8",
    );
    const sessionKey = "main";
    const sessionEntry = { sessionId: "session", updatedAt: Date.now(), totalTokens: 50_000 };
    runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "ok" }],
      meta: {
        ...scenario.meta,
        agentMeta: {
          ...scenario.meta.agentMeta,
          lastCallUsage: { input: 10_000, output: 500, total: 10_500 },
        },
      },
    });

    await createBaseRun({
      run: {
        agentId: "main",
        agentDir: path.join(rootDir, "agent"),
        workspaceDir,
        reasoningLevel: "on",
        config: {
          agents: { defaults: { compaction: { postCompactionSections: ["Session Startup"] } } },
        },
      },
      reply: {
        sessionEntry,
        sessionStore: { [sessionKey]: sessionEntry },
        sessionKey,
      },
    }).run();

    const events = peekSystemEvents(resolveSystemEventQueueKey(sessionKey, "main"));
    if (scenario.refreshed) {
      expect(events.some((event) => event.includes("Post-compaction context refresh"))).toBe(true);
    } else {
      expect(events).toHaveLength(0);
    }
  });
});

// #1591: real run-entry returns a copy of the selected candidate's result
// (mergeRunEntryExecutionTrace). A turn that answers only through the message tool, or
// stays silent, has no payloads and no error to find its continue_work elections by.
describe("runReplyAgent continue_work across run-entry's terminal result copy", () => {
  useContinuationCustodyTestState();

  const continuationConfig = {
    agents: {
      defaults: {
        continuation: {
          enabled: true,
          minDelayMs: 0,
          maxDelayMs: 1_000,
          defaultDelayMs: 1_000,
          maxChainLength: 3,
        },
      },
    },
  } satisfies OpenClawConfig;

  type ElectingParams = {
    continueWorkOpts?: {
      requestContinuation?: (request: { reason: string; delaySeconds: number }) => void;
    };
  };

  const agentMeta = { provider: "anthropic", model: "claude", usage: { input: 2, output: 3 } };
  const textTurn = () => ({
    payloads: [{ text: "Working on it" }],
    meta: { agentMeta },
  });
  // A final Discord reply sent through the message tool leaves no reply payload behind.
  const messageToolTurn = (meta = agentMeta) => ({
    payloads: undefined,
    didSendViaMessagingTool: true,
    didDeliverSourceReplyViaMessageTool: true,
    messagingToolSentTexts: ["Working on it"],
    messagingToolSentTargets: [
      { tool: "message", provider: "discord", to: "channel:1", sourceReplyFinal: true },
    ],
    meta: { agentMeta: meta, terminalReply: { disposition: "message_tool" } },
  });
  const silentTurn = () => ({
    payloads: undefined,
    meta: { agentMeta, terminalReply: { disposition: "silent" } },
  });

  function electThenReturn(reasons: string[], result: Record<string, unknown>) {
    runEmbeddedAgentMock.mockImplementationOnce(async (params: ElectingParams) => {
      for (const reason of reasons) {
        params.continueWorkOpts?.requestContinuation?.({ reason, delaySeconds: 1 });
      }
      return result;
    });
  }

  // The primary candidate completes, then the turn falls back to a second model, which wins.
  async function fallBackToGemini(params: TestModelFallbackRunnerParams) {
    await runInitialModelFallbackAttempt(params);
    return {
      result: await runFallbackModelAttempt(params, "google", "gemini-2.5-pro", "rate_limit"),
      provider: "google",
      model: "gemini-2.5-pro",
      attempts: [
        { provider: "anthropic", model: "claude", error: "rate limited", reason: "rate_limit" },
      ],
    };
  }
  const geminiMeta = { ...agentMeta, provider: "google", model: "gemini-2.5-pro" };

  // A chain already under way makes this a continuation wake, which keeps its chain count.
  async function runDiscordTurn(sessionKey: string, chain?: Partial<SessionEntry>) {
    setRuntimeConfigSnapshot(continuationConfig);
    const { reply } = await storedSession(chain, sessionKey);
    await createBaseRun({
      context: {
        Provider: "discord",
        Surface: "discord",
        OriginatingTo: "channel:1",
        AccountId: "primary",
        MessageSid: "msg",
      },
      run: {
        agentId: "main",
        agentDir: path.join(rootDir, "agent"),
        messageProvider: "discord",
        config: continuationConfig,
      },
      reply: { ...reply, ...(chain ? { isContinuationWake: true } : {}) },
    }).run();
    const records = await listCustodyRecordsForTest({ ownerSessionKey: sessionKey });
    return records.map((record) => ({
      status: record.status,
      reason: custodyStateForTest(record).reason,
    }));
  }

  it.each([
    ["a text turn", textTurn],
    ["a Discord message-tool-only turn", () => messageToolTurn()],
    ["a silent turn", silentTurn],
  ])("schedules the continue_work elected in %s", async (_name, turn) => {
    electThenReturn(["check the build receipt"], turn());

    await expect(runDiscordTurn("agent:main:discord:channel:1")).resolves.toEqual([
      { status: "queued", reason: "check the build receipt" },
    ]);
  });

  it("schedules a bracket CONTINUE_WORK kept only in a silent turn's raw text", async () => {
    const silent = silentTurn();
    electThenReturn([], {
      ...silent,
      meta: { ...silent.meta, finalAssistantRawText: "Checked the queue.\n[[CONTINUE_WORK:1]]" },
    });

    await expect(runDiscordTurn("agent:main:discord:channel:4")).resolves.toMatchObject([
      { status: "queued" },
    ]);
  });

  // A cap refusal is still named on the next turn, instead of the election vanishing.
  it("names the chain cap that refuses a message-tool-only turn's continue_work", async () => {
    const sessionKey = "agent:main:discord:channel:5";
    electThenReturn(["one step past the chain cap"], messageToolTurn());

    await expect(
      runDiscordTurn(sessionKey, {
        continuationChainCount: 3,
        continuationChainStartedAt: Date.now() - 10_000,
        continuationChainTokens: 10,
        continuationChainId: "00000000-0000-4000-8000-000000015911",
      }),
    ).resolves.toEqual([]);
    expect(
      peekSystemEvents(resolveSystemEventQueueKey(sessionKey, "main")).filter((text) =>
        text.includes("not scheduled"),
      ),
    ).toEqual(["[continuation] continue_work election was not scheduled (chain cap)."]);
  });

  it("schedules the winning fallback candidate's election, never the losing candidate's", async () => {
    electThenReturn(["losing candidate step"], textTurn());
    electThenReturn(["winning candidate step"], messageToolTurn(geminiMeta));
    runWithModelFallbackMock.mockImplementationOnce(fallBackToGemini);

    await expect(runDiscordTurn("agent:main:discord:channel:2")).resolves.toEqual([
      { status: "queued", reason: "winning candidate step" },
    ]);
  });

  it("schedules nothing when only the losing fallback candidate elected continue_work", async () => {
    electThenReturn(["losing candidate step"], textTurn());
    electThenReturn([], messageToolTurn(geminiMeta));
    runWithModelFallbackMock.mockImplementationOnce(fallBackToGemini);

    await expect(runDiscordTurn("agent:main:discord:channel:3")).resolves.toEqual([]);
  });
});
