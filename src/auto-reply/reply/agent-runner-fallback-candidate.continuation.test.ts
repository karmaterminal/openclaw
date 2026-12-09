import { describe, expect, it } from "vitest";
import { mergeRunEntryExecutionTrace } from "../../agents/embedded-agent-runner/run-entry-terminal.js";
import type { EmbeddedAgentRunResult } from "./agent-runner-execution.types.js";
import {
  recordFallbackContinuationAttempt,
  selectFallbackContinuationMetadata,
} from "./agent-runner-fallback-candidate.js";

function createResult(text: string): EmbeddedAgentRunResult {
  return {
    payloads: [{ text }],
    meta: {
      durationMs: 1,
      error: {
        kind: "incomplete_turn",
        message: `${text} failed`,
      },
    },
  };
}

describe("selectFallbackContinuationMetadata", () => {
  it("retains a silent winner's election after run-entry copies its result", () => {
    const result: EmbeddedAgentRunResult = {
      meta: { durationMs: 1, terminalReply: { disposition: "silent" } },
    };
    const records: Parameters<typeof recordFallbackContinuationAttempt>[0] = [];
    const recorded = recordFallbackContinuationAttempt(records, {
      result,
      continueWorkRequests: [{ reason: "finish receipt", delaySeconds: 5 }],
    });
    const copied = mergeRunEntryExecutionTrace({
      result: recorded,
      config: {},
      terminalStatus: "ok",
      provider: "anthropic",
      model: "claude",
      requestedProvider: "anthropic",
      requestedModel: "claude",
      fallbackAttempts: [],
    });
    expect(selectFallbackContinuationMetadata(copied, records).continueWorkRequests).toEqual([
      { reason: "finish receipt", delaySeconds: 5 },
    ]);
  });

  it("does not borrow a losing silent candidate's election", () => {
    const records: Parameters<typeof recordFallbackContinuationAttempt>[0] = [];
    recordFallbackContinuationAttempt(records, {
      result: { meta: { durationMs: 1, terminalReply: { disposition: "silent" } } },
      continueWorkRequests: [{ reason: "loser", delaySeconds: 5 }],
    });
    const winner = recordFallbackContinuationAttempt(records, {
      result: { meta: { durationMs: 1, terminalReply: { disposition: "silent" } } },
      continueWorkRequests: [],
    });
    const copied = mergeRunEntryExecutionTrace({
      result: winner,
      config: {},
      terminalStatus: "ok",
      provider: "anthropic",
      model: "claude",
      requestedProvider: "anthropic",
      requestedModel: "claude",
      fallbackAttempts: [],
    });
    expect(selectFallbackContinuationMetadata(copied, records).continueWorkRequests).toEqual([]);
  });
  it("keeps requests from an earlier preferred result after exhausted-result merging", () => {
    const preferredResult = createResult("preferred");
    const latestResult = createResult("latest");
    const mergedResult: EmbeddedAgentRunResult = {
      ...latestResult,
      payloads: preferredResult.payloads,
      meta: {
        ...latestResult.meta,
        error: preferredResult.meta.error,
      },
    };

    expect(
      selectFallbackContinuationMetadata(mergedResult, [
        {
          result: preferredResult,
          continueWorkRequests: [{ reason: "continue preferred", delaySeconds: 5 }],
          compactionTraceparent: "00-preferred",
          rawContinuationText: "preferred\n[[CONTINUE_DELEGATE: preferred task]]",
        },
        {
          result: latestResult,
          continueWorkRequests: [{ reason: "continue latest", delaySeconds: 10 }],
          compactionTraceparent: "00-latest",
          rawContinuationText: "latest\n[[CONTINUE_DELEGATE: latest task]]",
        },
      ]),
    ).toEqual({
      continueWorkRequests: [{ reason: "continue preferred", delaySeconds: 5 }],
      compactionTraceparent: "00-preferred",
      rawContinuationText: "preferred\n[[CONTINUE_DELEGATE: preferred task]]",
    });
  });
});
