import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadSessionEntry } from "../../config/sessions/session-accessor.js";
import type { SessionSystemPromptReport } from "../../config/sessions/session-system-prompt-report.js";
import { resetAgentEventsForTest } from "../../infra/agent-events.js";
import { peekSystemEventEntries, resetSystemEventsForTest } from "../../infra/system-events.js";
import {
  expectLogExcludes,
  expectMockCallFields,
  expectRecordFields,
} from "./run.continuation-fixture.test-support.js";
import {
  type makeAttemptResult,
  makeCompactionSuccess,
  makeOverflowError,
} from "./run.overflow-compaction.fixture.js";
import {
  mockedBuildEmbeddedRunPayloads,
  mockedCompactDirect,
  mockedLog,
  mockedRunEmbeddedAttempt,
  resetRunOverflowCompactionHarnessMocks,
} from "./run.overflow-compaction.harness.js";
import {
  createSharedRunIntegrationSession,
  loadSharedRunIntegrationHarness,
} from "./run.shared-integration-harness.test-support.js";

let runEmbeddedAgent: typeof import("./run.js").runEmbeddedAgent;
let fixture: Awaited<ReturnType<typeof createSharedRunIntegrationSession>> | undefined;
let overflowBaseRunParams: Awaited<
  ReturnType<typeof createSharedRunIntegrationSession>
>["runParams"];

/**
 * The case's continuation config over the harness config. Upstream #203271 removed the implicit
 * default model, so a case config must keep the harness's configured model.
 */
function withHarnessConfig<T extends { agents?: { defaults?: object } }>(config: T) {
  const base = overflowBaseRunParams.config ?? {};
  return {
    ...base,
    ...config,
    agents: {
      ...base.agents,
      ...config.agents,
      defaults: { ...base.agents?.defaults, ...config.agents?.defaults },
    },
  };
}

/**
 * A provider limit under the declared 200k budget, in the first warning band below the built-in
 * compaction trigger. Upstream #204210 moved that trigger from 75% (150k) to 85% (170k) of the
 * window, so the overflow keeps its old place 15k under it.
 */
const UNDER_TRIGGER_OVERFLOW = "prompt is too long: 155000 tokens > 154000 maximum";

/** Attempts report the case's own session id; the durable writer fence rejects any other. */
function makeCaseAttemptResult(
  overrides?: Parameters<typeof makeAttemptResult>[0],
): ReturnType<typeof makeAttemptResult> {
  if (!fixture) {
    throw new Error("overflow recovery case fixture is not initialized");
  }
  return fixture.makeAttemptResult(overrides);
}

function mockOverflowRetrySuccess(params: {
  runEmbeddedAttempt: {
    mockResolvedValueOnce: (value: ReturnType<typeof makeAttemptResult>) => unknown;
  };
  compactDirect: {
    mockImplementationOnce: (
      implementation: () => Promise<ReturnType<typeof makeCompactionSuccess>>,
    ) => unknown;
  };
  overflowMessage?: string;
  beforeCompact?: () => void;
  overflowAttempt?: Parameters<typeof makeAttemptResult>[0];
}) {
  const overflowError = makeOverflowError(params.overflowMessage);

  params.runEmbeddedAttempt.mockResolvedValueOnce(
    makeCaseAttemptResult({
      ...params.overflowAttempt,
      terminal: { kind: "failed", source: "prompt", error: overflowError },
    }),
  );
  params.runEmbeddedAttempt.mockResolvedValueOnce(makeCaseAttemptResult());
  params.compactDirect.mockImplementationOnce(async () => {
    params.beforeCompact?.();
    return makeCompactionSuccess({
      summary: "Compacted session",
      firstKeptEntryId: "entry-5",
      tokensBefore: 150000,
    });
  });

  return overflowError;
}

describe("runEmbeddedAgent overflow recovery continuation", () => {
  beforeAll(async () => {
    runEmbeddedAgent = await loadSharedRunIntegrationHarness();
  });

  beforeEach(async () => {
    fixture = await createSharedRunIntegrationSession();
    overflowBaseRunParams = fixture.runParams;
    resetAgentEventsForTest();
    resetSystemEventsForTest();
    resetRunOverflowCompactionHarnessMocks();
    mockedBuildEmbeddedRunPayloads.mockReturnValue([{ text: "ok" }]);
  });

  afterEach(async () => {
    try {
      await fixture?.cleanup();
    } finally {
      fixture = undefined;
      resetSystemEventsForTest();
    }
  });

  it("passes trigger=overflow when retrying compaction after context overflow", async () => {
    const config = {
      agents: {
        defaults: {
          continuation: {
            enabled: true,
            contextPressureThreshold: 0.8,
          },
        },
      },
    };
    const pressureEvents: ReturnType<typeof peekSystemEventEntries> = [];
    mockOverflowRetrySuccess({
      runEmbeddedAttempt: mockedRunEmbeddedAttempt,
      compactDirect: mockedCompactDirect,
      beforeCompact: () => {
        expect(loadSessionEntry(overflowBaseRunParams.sessionTarget!)).not.toHaveProperty(
          "lastContextPressureBand",
        );
        pressureEvents.push(
          ...peekSystemEventEntries(overflowBaseRunParams.sessionKey).filter((event) =>
            event.text.includes("[system:context-pressure]"),
          ),
        );
      },
    });

    await runEmbeddedAgent({
      ...overflowBaseRunParams,
      config: withHarnessConfig(config),
    });

    expect(mockedCompactDirect).toHaveBeenCalledTimes(1);
    const compactParams = expectMockCallFields(mockedCompactDirect, {
      sessionId: overflowBaseRunParams.sessionId,
      sessionTarget: expect.objectContaining({
        sessionId: overflowBaseRunParams.sessionId,
        sessionKey: overflowBaseRunParams.sessionKey,
      }),
    });
    expectRecordFields(compactParams.runtimeContext, {
      trigger: "overflow",
      authProfileId: "test-profile",
    });
    // An overflow is past the built-in trigger: compaction owns it, so nothing warns about it.
    expect(pressureEvents).toEqual([]);
  });

  it("does not enqueue overflow pressure guidance when continuation is disabled", async () => {
    const config = {
      agents: {
        defaults: {
          continuation: {
            enabled: false,
            contextPressureThreshold: 0.8,
          },
        },
      },
    };
    mockOverflowRetrySuccess({
      runEmbeddedAttempt: mockedRunEmbeddedAttempt,
      compactDirect: mockedCompactDirect,
    });

    await runEmbeddedAgent({
      ...overflowBaseRunParams,
      config: withHarnessConfig(config),
    });

    expect(
      peekSystemEventEntries(overflowBaseRunParams.sessionKey).filter((event) =>
        event.text.includes("[system:context-pressure]"),
      ),
    ).toHaveLength(0);
    expect(loadSessionEntry(overflowBaseRunParams.sessionTarget!)).not.toHaveProperty(
      "lastContextPressureBand",
    );
  });

  it("uses the canonical session identity when sessionKey is empty on overflow path", async () => {
    const config = {
      agents: {
        defaults: {
          continuation: {
            enabled: true,
            contextPressureThreshold: 0.8,
          },
        },
      },
    };
    let sawCanonicalPressureEvent = false;
    mockOverflowRetrySuccess({
      runEmbeddedAttempt: mockedRunEmbeddedAttempt,
      compactDirect: mockedCompactDirect,
      overflowMessage: UNDER_TRIGGER_OVERFLOW,
      beforeCompact: () => {
        sawCanonicalPressureEvent = peekSystemEventEntries(
          overflowBaseRunParams.sessionTarget.sessionKey,
        ).some((event) => event.text.includes("[system:context-pressure]"));
      },
    });

    await runEmbeddedAgent({
      ...overflowBaseRunParams,
      sessionKey: "",
      config: withHarnessConfig(config),
    });

    expect(sawCanonicalPressureEvent).toBe(true);
    expectLogExcludes(mockedLog.warn, "[session-key:missing] site=pi-runner.overflow-compaction");
  });

  it("names the handoff tool the overflowing attempt reported", async () => {
    const config = {
      agents: { defaults: { continuation: { enabled: true, contextPressureThreshold: 0.8 } } },
    };
    // A whole report: upstream's session replica interns each report subtree it persists.
    const report: SessionSystemPromptReport = {
      source: "run",
      generatedAt: 0,
      systemPrompt: { chars: 0, projectContextChars: 0, nonProjectContextChars: 0 },
      injectedWorkspaceFiles: [],
      skills: { promptChars: 0, entries: [] },
      tools: {
        listChars: 0,
        schemaChars: 0,
        entries: [{ name: "continue_delegate", summaryChars: 0, schemaChars: 0 }],
      },
    };
    let warnings: string[] = [];
    mockOverflowRetrySuccess({
      runEmbeddedAttempt: mockedRunEmbeddedAttempt,
      compactDirect: mockedCompactDirect,
      overflowMessage: UNDER_TRIGGER_OVERFLOW,
      overflowAttempt: { systemPromptReport: report },
      beforeCompact: () => {
        warnings = peekSystemEventEntries(overflowBaseRunParams.sessionKey)
          .map((event) => event.text)
          .filter((text) => text.includes("[system:context-pressure]"));
      },
    });

    await runEmbeddedAgent({ ...overflowBaseRunParams, config: withHarnessConfig(config) });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("continue_delegate(mode='post-compaction'");
  });
});
