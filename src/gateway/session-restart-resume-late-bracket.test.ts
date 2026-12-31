import { afterEach, expect, it, vi } from "vitest";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { scanCompletedRunsForPersistedLateBrackets } from "./session-restart-resume-custody.js";

const stored = vi.hoisted(() => ({ onRead: () => {} }));
// mock-isolation: The stored row answers at once, after the registry changed during the read.
vi.mock("../agents/subagents/registry/subagent-registry-read-cache.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../agents/subagents/registry/subagent-registry-read-cache.js")
  >()),
  readStoredSubagentRun: async () => {
    stored.onRead();
    return { continuationBracketResolvedAt: 42 };
  },
}));

afterEach(() => {
  subagentRuns.clear();
  vi.restoreAllMocks();
});

const requesterSessionKey = "agent:main:late-bracket";

function completedRun() {
  const run = createSubagentRunRecord({
    runId: "late-bracket-child",
    requesterSessionKey,
    requesterAgentId: "main",
    cleanupCompletedAt: 3,
    execution: { status: "terminal", startedAt: 1, endedAt: 2, outcome: { status: "ok" } },
  });
  subagentRuns.set(run.runId, run);
  vi.spyOn(subagentRuns, "isCompletionAuthorityRetired").mockReturnValue(true);
  return run;
}

it("keeps what the registry changed while the stored row was read", async () => {
  const run = completedRun();
  stored.onRead = () => subagentRuns.set(run.runId, { ...run, label: "renamed meanwhile" });
  await scanCompletedRunsForPersistedLateBrackets(requesterSessionKey, "main");
  expect(subagentRuns.get(run.runId)).toMatchObject({
    label: "renamed meanwhile",
    continuationBracketResolvedAt: 42,
  });
});

it("does not bring back a run the registry dropped while the stored row was read", async () => {
  const run = completedRun();
  stored.onRead = () => void subagentRuns.delete(run.runId);
  await scanCompletedRunsForPersistedLateBrackets(requesterSessionKey, "main");
  expect(subagentRuns.has(run.runId)).toBe(false);
});
