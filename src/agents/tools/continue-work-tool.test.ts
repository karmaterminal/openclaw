import { afterEach, describe, expect, it, vi } from "vitest";
import {
  emitContinuationWorkSpan,
  resetContinuationTracer,
  setContinuationTracer,
  type Span,
  type SpanAttributes,
  type SpanStatus,
  type StartSpanOptions,
  type Tracer,
} from "../../infra/continuation-tracer.js";
import {
  resetDiagnosticTraceContextForTest,
  runWithDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import { createContinueWorkTool, type ContinueWorkRequest } from "./continue-work-tool.js";

const captureOperatorContinuation = vi.hoisted(() => vi.fn());
// mock-isolation: The real capture reads the live Gateway caller's operator authority; these cases script which custody continue_work retains.
vi.mock("../../gateway/server-plugin-in-process-authority.js", () => ({
  captureOperatorToolGatewayContinuationContext: captureOperatorContinuation,
}));

// Mock continuation config for deterministic delay resolution in tests.
// mock-isolation: Fixed bounds stand in for the operator config; the real module loads the config loader.
vi.mock("../../auto-reply/continuation/config.js", () => ({
  resolveContinuationRuntimeConfig: () => ({
    defaultDelayMs: 15_000,
    minDelayMs: 5_000,
    maxDelayMs: 300_000,
    maxChainLength: 10,
    costCapTokens: 500_000,
    maxDelegatesPerTurn: 5,
  }),
  clampDelayMs: (
    rawMs: number | undefined,
    config: { defaultDelayMs: number; minDelayMs: number; maxDelayMs: number },
  ) => {
    const requested = rawMs ?? config.defaultDelayMs;
    if (requested <= 0) {
      return 0;
    }
    return Math.max(config.minDelayMs, Math.min(config.maxDelayMs, requested));
  },
}));

const ACTIVE_TRACEPARENT = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00";
const ATTACKER_TRACEPARENT = "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01";
const ACTIVE_TRACE_CONTEXT: DiagnosticTraceContext = {
  traceId: "0af7651916cd43dd8448eb211c80319c",
  spanId: "b7ad6b7169203331",
  traceFlags: "00",
};

type RecordedSpan = {
  name: string;
  options?: StartSpanOptions;
  statusCalls: Array<{ status: SpanStatus; message?: string }>;
  ended: boolean;
};

function createRecordingTracer(): { tracer: Tracer; spans: RecordedSpan[] } {
  const spans: RecordedSpan[] = [];
  const tracer: Tracer = {
    startSpan(name: string, options?: StartSpanOptions): Span {
      const span: RecordedSpan = {
        name,
        options,
        statusCalls: [],
        ended: false,
      };
      spans.push(span);
      return {
        setAttributes(_attrs: SpanAttributes): void {},
        setStatus(status: SpanStatus, message?: string): void {
          span.statusCalls.push({ status, message });
        },
        recordException(): void {},
        end(): void {
          span.ended = true;
        },
      };
    },
  };
  return { tracer, spans };
}

describe("continue_work tool", () => {
  afterEach(() => {
    captureOperatorContinuation.mockReset();
    resetContinuationTracer();
    resetDiagnosticTraceContextForTest();
  });

  function makeTool(
    overrides?: Partial<{
      agentSessionKey: string | undefined;
      requestContinuation: (request: ContinueWorkRequest) => void;
    }>,
  ) {
    return createContinueWorkTool({
      agentSessionKey: "test-session",
      requestContinuation: vi.fn(),
      ...overrides,
    });
  }

  it("does not expose attachment-bearing input fields", () => {
    const schema = JSON.stringify(makeTool().parameters);
    expect(schema).not.toContain('"attachments"');
    expect(schema).not.toContain('"attachAs"');
  });

  it("elects another turn without claiming post-turn scheduling has completed", async () => {
    const requestContinuation = vi.fn();
    const tool = makeTool({ requestContinuation });

    const result = (
      await tool.execute("call-1", {
        reason: "Need one more turn to finish the summary.",
      })
    )?.details as Record<string, unknown>;

    expect(requestContinuation).toHaveBeenCalledWith({
      reason: "Need one more turn to finish the summary.",
      delaySeconds: 0,
    });
    expect(result).toEqual({
      status: "elected",
      delaySeconds: 0,
    });
  });

  it("captures live operator custody before accepting a continue_work request", async () => {
    const custody = {
      operatorAuthority: {},
      assertCurrent: vi.fn(),
      release: vi.fn(),
      runWithRequester: <T>(run: () => Promise<T>): Promise<T> => run(),
    };
    captureOperatorContinuation.mockReturnValue(Promise.resolve(custody));
    const requestContinuation = vi.fn();
    const tool = makeTool({ requestContinuation });
    await tool.execute("call-operator", { reason: "bounded follow-up" });
    expect(captureOperatorContinuation).toHaveBeenCalledWith({ sessionKey: "test-session" });
    expect(requestContinuation).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "bounded follow-up",
        operatorContinuation: custody,
      }),
    );
    expect(custody.release).not.toHaveBeenCalled();
  });

  it("tells models when the armed turn starts and not to use continue_work for wait or park loops", () => {
    const tool = makeTool();

    expect(tool.description).toContain("You control when your next turn happens");
    expect(tool.description).toContain("take your next turn in this same session");
    expect(tool.description).toContain("Put the action you will take in reason");
    expect(tool.description).toContain("Do not use continue_work to wait, yield, stand by, park");
    expect(tool.description).toContain("An unarmed intention will not wake you by itself");
    expect(tool.description).toContain("right after this reply or delaySeconds later");
    expect(tool.description).toContain(
      "If a cap refuses this call after your turn ends, you are told on your next turn in this session, if one happens; the refused call does not itself wake you.",
    );
    expect(tool.description).toContain(
      "an external build's final receipt that no background command will wake you for",
    );
    // #1593 revision 2: several armed turns, the chain's bounds, and a receipt that names when
    // the turn is armed. The yield tool is not named; only a yield tool that exists is meant.
    for (const phrase of [
      "Each call requests one future turn",
      "up to the chain limit its wake shows",
      "a message or heartbeat starts a fresh count",
      "Four idle woken turns in a row",
      "does nothing but re-arm, yield, or read or react to messages",
      "continue_work({reason: ",
      "your woken turn quotes it",
      "an available yield tool, not another continue_work",
      'The receipt says "elected"',
      "The request is armed only when this reply ends and passes the caps.",
    ]) {
      expect(tool.description).toContain(phrase);
    }
    expect(tool.description).not.toMatch(/sessions_spawn|sessions_yield/);
    expect(tool.description).not.toContain('"scheduled"');
    expect(tool.description).not.toMatch(
      /nothing else wakes you|wakes you only|only silent-wake|generation cycle/,
    );
    const schema = JSON.stringify(tool.parameters);
    for (const phrase of [
      "The next step you will take.",
      "Write it to stand alone: your woken turn quotes it.",
      "counted from the end of this reply",
      "0 or omitted = right after this reply ends.",
      "up to 24 h by default",
      "the receipt gives the delay actually used",
    ]) {
      expect(schema).toContain(phrase);
    }
  });

  it("does not expose diagnostic traceparent as a model-facing parameter", () => {
    const tool = makeTool();

    expect(JSON.stringify(tool.parameters)).not.toContain("traceparent");
  });

  it("keeps traceparent absent when the optional carrier is omitted", async () => {
    const requestContinuation = vi.fn();
    const tool = makeTool({ requestContinuation });

    const result = (
      await tool.execute("call-no-traceparent", {
        reason: "Continue without a traced parent.",
      })
    )?.details as Record<string, unknown>;

    expect(requestContinuation).toHaveBeenCalledWith({
      reason: "Continue without a traced parent.",
      delaySeconds: 0,
    });
    expect(result).toEqual({
      status: "elected",
      delaySeconds: 0,
    });
    expect(result).not.toHaveProperty("traceparent");
  });

  it("honors an explicit delaySeconds value", async () => {
    const requestContinuation = vi.fn();
    const tool = makeTool({ requestContinuation });

    const result = (
      await tool.execute("call-2", {
        reason: "Wait for the background write to settle.",
        delaySeconds: 15,
      })
    )?.details as Record<string, unknown>;

    expect(requestContinuation).toHaveBeenCalledWith({
      reason: "Wait for the background write to settle.",
      delaySeconds: 15,
    });
    expect(result).toEqual({
      status: "elected",
      delaySeconds: 15,
    });
  });

  it("accepts string-encoded delaySeconds values", async () => {
    const requestContinuation = vi.fn();
    const tool = makeTool({ requestContinuation });

    const result = (
      await tool.execute("call-delay-string", {
        reason: "Wait for the background write to settle.",
        delaySeconds: "5",
      })
    )?.details as Record<string, unknown>;

    expect(requestContinuation).toHaveBeenCalledWith({
      reason: "Wait for the background write to settle.",
      delaySeconds: 5,
    });
    expect(result).toEqual({
      status: "elected",
      delaySeconds: 5,
    });
  });

  it("threads the active runtime trace context into the continuation work span", async () => {
    const { tracer, spans } = createRecordingTracer();
    setContinuationTracer(tracer);
    const requestContinuation = vi.fn((request: ContinueWorkRequest) => {
      emitContinuationWorkSpan({
        chainId: "019dcf57-b536-77cc-834b-b803d9262032",
        chainStepRemaining: 1,
        delayMs: request.delaySeconds * 1000,
        reason: request.reason,
        traceparent: request.traceparent,
      });
    });

    const tool = makeTool({ requestContinuation });

    const result = (
      await runWithDiagnosticTraceContext(ACTIVE_TRACE_CONTEXT, () =>
        tool.execute("call-traceparent", {
          reason: "Continue a traced chain.",
        }),
      )
    )?.details as Record<string, unknown>;

    expect(requestContinuation).toHaveBeenCalledWith({
      reason: "Continue a traced chain.",
      delaySeconds: 0,
      traceparent: ACTIVE_TRACEPARENT,
    });
    expect(result).toMatchObject({
      status: "elected",
      delaySeconds: 0,
    });
    expect(result).not.toHaveProperty("traceparent");
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({
      name: "continuation.work",
      options: { traceparent: ACTIVE_TRACEPARENT },
      statusCalls: [{ status: "OK", message: undefined }],
      ended: true,
    });
  });

  it("ignores a syntactically valid hidden model traceparent", async () => {
    const requestContinuation = vi.fn();
    const tool = makeTool({ requestContinuation });

    await runWithDiagnosticTraceContext(ACTIVE_TRACE_CONTEXT, () =>
      tool.execute("call-hidden-traceparent", {
        reason: "Continue with internal context.",
        traceparent: ATTACKER_TRACEPARENT,
      }),
    );

    expect(requestContinuation).toHaveBeenCalledWith({
      reason: "Continue with internal context.",
      delaySeconds: 0,
      traceparent: ACTIVE_TRACEPARENT,
    });
    expect(ACTIVE_TRACEPARENT).not.toBe(ATTACKER_TRACEPARENT);
  });

  it("auto-picks the active runtime trace context when traceparent is omitted", async () => {
    const requestContinuation = vi.fn();
    const tool = makeTool({ requestContinuation });

    const result = (
      await runWithDiagnosticTraceContext(ACTIVE_TRACE_CONTEXT, () =>
        tool.execute("call-active-traceparent", {
          reason: "Continue with the active trace.",
        }),
      )
    )?.details as Record<string, unknown>;

    expect(requestContinuation).toHaveBeenCalledWith({
      reason: "Continue with the active trace.",
      delaySeconds: 0,
      traceparent: ACTIVE_TRACEPARENT,
    });
    expect(result).toMatchObject({
      status: "elected",
      delaySeconds: 0,
    });
    expect(result).not.toHaveProperty("traceparent");
  });

  it("requires a reason", async () => {
    const tool = makeTool();
    await expect(tool.execute("call-3", {})).rejects.toThrow(/reason required/i);
  });

  it("requires an active session", async () => {
    const tool = makeTool({ agentSessionKey: undefined });
    await expect(tool.execute("call-4", { reason: "Need another turn" })).rejects.toThrow(
      /requires an active session/i,
    );
  });
});
