import { describe, expect, it } from "vitest";
import { mergeEmbeddedAgentRunResultForModelFallbackExhaustion } from "../../agents/embedded-agent-runner/result-fallback-classifier.js";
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
  // run-entry always returns a copy of the selected result (mergeRunEntryExecutionTrace).
  function terminalCopy(result: EmbeddedAgentRunResult): EmbeddedAgentRunResult {
    return mergeRunEntryExecutionTrace({
      result,
      config: {},
      terminalStatus: "ok",
      provider: "anthropic",
      model: "claude",
      requestedProvider: "anthropic",
      requestedModel: "claude",
      fallbackAttempts: [],
    });
  }

  function silentResult(): EmbeddedAgentRunResult {
    return { meta: { durationMs: 1, terminalReply: { disposition: "silent" } } };
  }

  it("finds a silent attempt's metadata on run-entry's copy of its result (#1591)", () => {
    const records: Parameters<typeof recordFallbackContinuationAttempt>[0] = [];
    const result = recordFallbackContinuationAttempt(records, {
      result: silentResult(),
      continueWorkRequests: [{ reason: "check the build receipt", delaySeconds: 5 }],
      compactionTraceparent: "00-silent",
      rawContinuationText: "Checked.\n[[CONTINUE_WORK:5]]",
    });

    expect(selectFallbackContinuationMetadata(terminalCopy(result), records)).toEqual({
      continueWorkRequests: [{ reason: "check the build receipt", delaySeconds: 5 }],
      compactionTraceparent: "00-silent",
      rawContinuationText: "Checked.\n[[CONTINUE_WORK:5]]",
    });
  });

  it("never gives a losing attempt's metadata to a winner that recorded none", () => {
    const records: Parameters<typeof recordFallbackContinuationAttempt>[0] = [];
    recordFallbackContinuationAttempt(records, {
      result: silentResult(),
      continueWorkRequests: [{ reason: "losing candidate step", delaySeconds: 5 }],
      compactionTraceparent: "00-losing",
      rawContinuationText: "[[CONTINUE_WORK:5]]",
    });
    const winner = recordFallbackContinuationAttempt(records, {
      result: silentResult(),
      continueWorkRequests: [],
    });
    const none = {
      continueWorkRequests: undefined,
      compactionTraceparent: undefined,
      rawContinuationText: undefined,
    };

    expect(selectFallbackContinuationMetadata(terminalCopy(winner), records)).toEqual({
      ...none,
      continueWorkRequests: [],
    });
    // A CLI winner records no attempt at all.
    expect(selectFallbackContinuationMetadata(terminalCopy(silentResult()), records)).toEqual(none);
  });

  it("gives an exhausted merge of a silent preferred attempt nobody's metadata", () => {
    const records: Parameters<typeof recordFallbackContinuationAttempt>[0] = [];
    const preferredResult = recordFallbackContinuationAttempt(records, {
      result: silentResult(),
      continueWorkRequests: [{ reason: "continue preferred", delaySeconds: 5 }],
    });
    const latestResult = recordFallbackContinuationAttempt(records, {
      result: createResult("latest"),
      continueWorkRequests: [{ reason: "continue latest", delaySeconds: 10 }],
    });
    const merged = mergeEmbeddedAgentRunResultForModelFallbackExhaustion({
      latestResult,
      preferredResult,
    });

    // The merge keeps the latest attempt's stamp under the preferred attempt's silent reply.
    expect(
      selectFallbackContinuationMetadata(terminalCopy(merged), records).continueWorkRequests,
    ).toBeUndefined();
  });
});
