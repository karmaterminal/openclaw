import { mergeRunEntryExecutionTrace } from "../../agents/embedded-agent-runner/run-entry-terminal.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import type { FallbackAttempt } from "../../agents/model-fallback.types.js";

type TestFallbackResult = {
  outcome?: "completed" | "exhausted";
  result: EmbeddedAgentRunResult;
  provider: string;
  model: string;
  attempts: unknown[];
};

type TestFallbackRunner = (params: {
  provider: string;
  model: string;
  runCandidate: (provider: string, model: string) => Promise<EmbeddedAgentRunResult>;
}) => Promise<TestFallbackResult>;

type TestRunEntryParams = {
  selection: { provider: string; model: string };
  onAcceptedTerminal?: () => void | (() => void) | Promise<void | (() => void)>;
  runCandidate: (
    provider: string,
    model: string,
    options: {
      isFallbackRetry: boolean;
      modelRoutingProvenance: {
        requestedProvider: string;
        requestedModel: string;
        stage: "initial";
      };
      contextEngineLogicalTurnLease: object;
      onContextEngineTurnCandidate: () => void;
    },
  ) => Promise<EmbeddedAgentRunResult>;
};

const testDatabase = {
  db: { isOpen: true },
  agentId: "main",
  path: "/tmp/openclaw-agent-runner-test.sqlite",
};

export function createCurrentTestDatabaseEntry<T>(entry: T) {
  return {
    entry,
    databaseClaim: {
      database: testDatabase,
      identity: "agent-runner-test-database",
      isCurrent: () => true,
      assertCurrent: () => {},
      release: () => {},
    },
  };
}

export function isContinuationChainPatch(patch: object | null): boolean {
  return Boolean(
    patch &&
    [
      "continuationChainCount",
      "continuationChainStartedAt",
      "continuationChainTokens",
      "continuationChainId",
    ].some((key) => Object.hasOwn(patch, key)),
  );
}

export function createSuccessfulEmbeddedAgentEntryMock(
  getRunWithModelFallback: () => TestFallbackRunner,
) {
  return async (params: TestRunEntryParams) => {
    const { provider, model } = params.selection;
    const fallback = await getRunWithModelFallback()({
      provider,
      model,
      runCandidate: (nextProvider, nextModel) =>
        params.runCandidate(nextProvider, nextModel, {
          isFallbackRetry: false,
          modelRoutingProvenance: {
            requestedProvider: provider,
            requestedModel: model,
            stage: "initial",
          },
          contextEngineLogicalTurnLease: {},
          onContextEngineTurnCandidate: () => {},
        }),
    });
    // Like run-entry, return a copy of the selected result, never the candidate's own
    // object: identity-keyed lookups pass on the original and fail in production (#1591).
    const result = mergeRunEntryExecutionTrace({
      result: fallback.result,
      config: {},
      terminalStatus: "ok",
      provider: fallback.provider,
      model: fallback.model,
      requestedProvider: provider,
      requestedModel: model,
      fallbackAttempts: fallback.attempts as FallbackAttempt[],
    });
    const releaseAcceptedTerminalWork = await params.onAcceptedTerminal?.();
    try {
      return {
        ...fallback,
        result,
        outcome: "completed" as const,
        terminal: {
          outcome: { reason: "completed" as const, status: "ok" as const },
          metadata: {},
        },
        settleSessionOverride: async () => {},
      };
    } finally {
      releaseAcceptedTerminalWork?.();
    }
  };
}
