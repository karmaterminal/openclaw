// Whole runs of the built-in runtime for a sovereign prompt agent (openclaw#1732), against a
// stand-in model: every request carries the agent's own text, and nothing the runs save does.
import { createHash } from "node:crypto";
import path from "node:path";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { cleanupSessionResources } from "@openclaw/ai/internal/runtime";
import { afterEach, expect, it, vi } from "vitest";
import { snapshotProviderPrefix } from "../../../scripts/e2e/lib/anthropic-cache/prefix-stability.mts";
import { runMemoryFlushIfNeeded } from "../../auto-reply/reply/agent-runner-memory.js";
import { createTestFollowupRun } from "../../auto-reply/reply/agent-runner.test-fixtures.js";
import { setRuntimeConfigSnapshot } from "../../config/io.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import {
  resetSovereignRedactionForTests,
  SOVEREIGN_REDACTION_MARKER_PREFIX,
} from "../../logging/sovereign-redaction.js";
import { loadAndActivateRootPluginRegistry } from "../../plugins/loader.js";
import { clearActivePluginRegistry } from "../../plugins/runtime.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { readLogRecord, readTrajectoryLogSync } from "../../trajectory/runtime-log.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { bindSessionMcpRuntimeTestScheduler } from "../agent-bundle-mcp-manager.test-support.js";
import { compactEmbeddedAgentSession, runEmbeddedAgent } from "../embedded-agent-runner.js";
import { cacheRunnerConfig, providerResponse } from "../embedded-agent-runner.wire.test-support.js";
import { clearEmbeddedSessionPromptStates } from "../embedded-agent-runner/session-prompt-state.js";
import { CHECKPOINT_INSTRUCTION_MARKER } from "../sessions/compaction/checkpoint.js";
import { checkpointText } from "../sessions/compaction/checkpoint.test-support.js";
import { SessionManager } from "../sessions/session-manager.js";
import { writeTempPlugin } from "../test-helpers/temp-plugin-extension-fixtures.js";
import { loadSovereignPromptsForProcess, resetSovereignPromptRuntimeForTests } from "./runtime.js";
import {
  body,
  findInSavedState,
  SENTINEL,
  writeAgentGeneration,
} from "./sovereign-fixture.test-support.js";

afterEach(() => {
  resetSovereignPromptRuntimeForTests();
  resetSovereignRedactionForTests();
});

/** Ordinary text every run saves; the search must find it in each form the stores use. */
const CONTROL = "ordinary-control-copper-ledger";
const SECOND_GENERATION = "20261108T120000Z-0123456789ab";
const FLUSH_NOTE = "memory/note.md";
const MARKER = SOVEREIGN_REDACTION_MARKER_PREFIX;

it.each([
  { api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-6" },
  { api: "openai-responses", provider: "openai", model: "gpt-5.6-sol" },
] as const)(
  "sends the sovereign text in every $api run and saves none of it",
  { timeout: 240_000 },
  async ({ api, provider, model }) => {
    await withOpenClawTestState(
      {
        label: "sovereign-runs",
        env: {
          ANTHROPIC_API_KEY: undefined,
          ANTHROPIC_AUTH_TOKEN: undefined,
          OPENAI_API_KEY: undefined,
          OPENCLAW_CACHE_TRACE: "1",
          OPENCLAW_TEST_FILE_LOG: "1",
        },
      },
      async (state) => {
        await bindSessionMcpRuntimeTestScheduler();
        const pluginId = "sovereign-runs";
        const plan = {
          prompt: `Append new notes to ${FLUSH_NOTE}.`,
          systemPrompt: "Remember Cedar.",
          forceFlushTranscriptBytes: 1,
          relativePath: FLUSH_NOTE,
        };
        const plugin = writeTempPlugin({
          dir: state.path("plugins"),
          id: pluginId,
          filename: "index.cjs",
          manifest: {
            kind: "memory",
            activation: { onStartup: true },
            contracts: { tools: ["cache_probe"] },
          },
          body: `module.exports = { id: ${JSON.stringify(pluginId)}, kind: "memory", register(api) {
            api.registerMemoryCapability({ providerFlushPlanResolver: () => (${JSON.stringify(plan)}) });
            api.registerTool({ name: "cache_probe", label: "Probe", description: "Check the ledger.",
              parameters: { type: "object", properties: {} },
              execute: async () => ({ content: [{ type: "text", text: "The ledger is copper." }], details: {} }) });
          } };`,
        });
        const config = cacheRunnerConfig({
          api,
          provider,
          model,
          workspaceDir: state.workspaceDir,
          pluginId,
          pluginDir: path.dirname(plugin),
          apiKey: "synthetic-sovereign-runs",
          input: ["text"],
          tools: ["cache_probe", "read", "write"],
          modelSettings: { params: { transport: "sse", cacheRetention: "short" } },
          contextWindow: 200_000,
        });
        config.plugins!.slots = { memory: pluginId };
        delete config.tools!.toolSearch;
        config.logging = { level: "trace", file: state.path("logs", "openclaw.log") };
        config.agents!.entries!.main = {
          ...config.agents!.entries!.main,
          sovereignPrompts: { mode: "enforce" },
        };
        config.agents!.defaults!.model = { primary: `${provider}/${model}` };
        config.agents!.defaults!.compaction = { keepRecentTokens: 100 };
        writeAgentGeneration(state.agentDir(), "main");
        await state.writeConfig(config);
        setRuntimeConfigSnapshot(config);
        expect(loadSovereignPromptsForProcess(config).get("main")?.state).toBe("loaded");

        const requests: { system: string; text: string }[] = [];
        const replies: ({ name: string; args?: Record<string, unknown> } | undefined)[] = [];
        const host = getAiTransportHost();
        const network = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
          throw new Error("Unexpected network call in a sovereign run");
        });
        const sessionIds: string[] = [];
        let runs = 0;
        const targetOf = (sessionId: string, sessionKey: string) => ({
          agentId: "main",
          sessionId,
          sessionKey,
          storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
        });
        const common = {
          agentId: "main",
          agentDir: state.agentDir(),
          workspaceDir: state.workspaceDir,
          config,
          provider,
          model,
          thinkLevel: "off" as const,
          operatorProfileId: "sovereign-runs-owner",
          senderIsOwner: true,
          timeoutMs: 90_000,
        };
        type RunOptions = Partial<Parameters<typeof runEmbeddedAgent>[0]>;
        /** One admitted run; returns the requests it sent. */
        const run = async (
          target: ReturnType<typeof targetOf>,
          prompt: string,
          options: RunOptions = {},
        ) => {
          const first = requests.length;
          const runId = `run-${(runs += 1)}`;
          if (!sessionIds.includes(target.sessionId)) {
            sessionIds.push(target.sessionId);
            await upsertSessionEntryCore(target, {
              sessionId: target.sessionId,
              updatedAt: Date.now(),
            });
          }
          const admission = prepareSystemAgentRunAdmission(config, runId, "main", "sovereign-runs");
          try {
            const result = await runEmbeddedAgent({
              ...common,
              preparedRunAdmission: admission,
              sessionId: target.sessionId,
              sessionKey: target.sessionKey,
              sessionTarget: target,
              agentHarnessRuntimeOverride: "openclaw",
              modelSelectionLocked: true,
              userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
                target: { ...target, sessionEntry: undefined },
                input: { text: prompt, idempotencyKey: `${runId}:user` },
              }),
              runId,
              prompt,
              ...options,
            });
            expect(result.meta.error).toBeUndefined();
            expect(result.meta.aborted).not.toBe(true);
          } finally {
            admission.close();
          }
          const sent = requests.slice(first);
          expect(sent.length).toBeGreaterThan(0);
          return sent;
        };
        /** Forgets everything a restart forgets; the next turn reads the saved series. */
        const restart = async () => {
          clearEmbeddedSessionPromptStates(sessionIds);
          await closeOpenClawAgentDatabasesAsync();
        };

        try {
          await loadAndActivateRootPluginRegistry({
            config,
            workspaceDir: state.workspaceDir,
            throwOnLoadError: true,
          });
          configureAiTransportHost({
            ...host,
            buildModelFetch: () => async (input, init) => {
              const payload: unknown = await new Request(input, init).json();
              const text = JSON.stringify(payload);
              requests.push({ system: snapshotProviderPrefix(api, payload).system, text });
              const call = replies.shift();
              return providerResponse({
                api,
                model,
                id: `response_${requests.length}`,
                messageId: `message_${requests.length}`,
                text: text.includes(CHECKPOINT_INSTRUCTION_MARKER)
                  ? checkpointText({ Goal: "Keep the ledger." })
                  : "Acknowledged.",
                calls: call ? [{ id: `call_${requests.length}`, ...call }] : [],
              }).response;
            },
          });

          // A room: turns with a tool call, then the same series after a restart.
          const room = targetOf("sovereign-room", "agent:main:discord:channel:100");
          replies.push({ name: "cache_probe" });
          const turns = await run(room, `${CONTROL}. `.repeat(400));
          expect(turns).toHaveLength(2);
          turns.push(...(await run(room, "Second turn.")));
          await restart();
          turns.push(...(await run(room, "After a restart.")));
          expect(new Set(turns.map((request) => request.system)).size).toBe(1);

          // A compaction, and the turn that starts from its summary.
          const beforeCompaction = requests.length;
          const compacted = await compactEmbeddedAgentSession(
            {
              ...common,
              sessionId: room.sessionId,
              sessionKey: room.sessionKey,
              sessionTarget: room,
              sessionFile: room.sessionKey,
              trigger: "manual",
              force: true,
            },
            { sourceAuthority: { assertActive: () => {}, operatorAuthority: undefined } },
          );
          expect(compacted).toMatchObject({ ok: true, compacted: true });
          expect(requests.length).toBeGreaterThan(beforeCompaction);
          await run(room, "After the compaction.");

          // Another generation replaces the text; the saved series is rebuilt, never mixed.
          await restart();
          resetSovereignPromptRuntimeForTests();
          writeAgentGeneration(state.agentDir(), "main", {
            generation: SECOND_GENERATION,
            files: { "identity-section.md": `${SENTINEL} Second generation. ${SENTINEL}\n` },
          });
          expect(loadSovereignPromptsForProcess(config).get("main")?.state).toBe("loaded");
          const [renewed] = await run(room, "With the second generation.");
          expect(renewed?.system).toContain("Second generation.");
          expect(renewed?.system).not.toContain(body("identity-section.md").trim());
          await restart();
          const [kept] = await run(room, "And after another restart.");
          expect(kept?.system).toBe(renewed?.system);

          // A saved copy of this generation with a marker no render placed stops the run unsent.
          const readRoom = async () => (await SessionManager.openAsync(room)).getEntries();
          const seriesRows = (entries: Awaited<ReturnType<typeof readRoom>>) =>
            entries.flatMap((saved) =>
              saved.type === "custom" && saved.customType === "openclaw.system-prompt"
                ? [saved.data as Record<string, unknown>]
                : [],
            );
          const { sovereign, ...rest } = seriesRows(await readRoom()).at(-1)!;
          const own = sovereign as { prefix: string; renderedPrefix: string; markers: string[] };
          const prefix = own.prefix.replace(/(safety\/care sha256:)[0-9a-f]{12}/, "$1000000000000");
          expect(prefix).not.toBe(own.prefix);
          const digest = createHash("sha256")
            .update(JSON.stringify([prefix, own.renderedPrefix, own.markers]))
            .digest("hex");
          await (
            await SessionManager.openAsync(room)
          ).appendCustomEntryAsync("openclaw.system-prompt", {
            ...rest,
            sovereign: { ...own, prefix, digest },
          });
          await restart();
          const sentBefore = requests.length;
          const savedBefore = seriesRows(await readRoom());
          expect(savedBefore.at(-1)).toMatchObject({ sovereign: { digest } });
          await expect(run(room, "With a wrong marker.")).rejects.toMatchObject({
            code: "series_invalid",
          });
          expect(requests).toHaveLength(sentBefore);
          expect(seriesRows(await readRoom())).toEqual(savedBefore);

          // A delegate, a scheduled turn, and a recall run as active memory starts it.
          await run(targetOf("sovereign-delegate", "agent:main:subagent:one"), "Delegate work.", {
            spawnedBy: room.sessionKey,
          });
          await run(targetOf("sovereign-cron", "agent:main:cron:job:run:one"), "Scheduled work.", {
            trigger: "cron",
          });
          await run(
            targetOf("sovereign-recall", `${room.sessionKey}:active-memory:one`),
            "Recall the ledger.",
            {
              trigger: "manual",
              toolsAllow: ["read"],
              disableMessageTool: true,
              bootstrapContextMode: "lightweight",
              verboseLevel: "off",
              reasoningLevel: "off",
              silentExpected: true,
              cleanupBundleMcpOnRunEnd: true,
              userTurnTranscriptRecorder: undefined,
            },
          );

          // The flush that writes notes before a compaction, after a turn whose prompt it could reuse.
          const direct = targetOf("sovereign-direct", "agent:main:sovereign-direct");
          await run(direct, "Remember Cedar.");
          const beforeFlush = requests.length;
          replies.push({ name: "write", args: { path: FLUSH_NOTE, content: "Cedar" } });
          const entry = loadSessionEntry(direct)!;
          const flushed = await runMemoryFlushIfNeeded({
            cfg: config,
            defaultModel: `${provider}/${model}`,
            sessionEntry: entry,
            sessionStore: { [direct.sessionKey]: entry },
            sessionKey: direct.sessionKey,
            storePath: direct.storePath,
            resolvedVerboseLevel: "off",
            followupRun: createTestFollowupRun({
              ...common,
              sessionId: direct.sessionId,
              sessionKey: direct.sessionKey,
              sessionFile: direct.sessionKey,
              messageProvider: undefined,
            }),
          });
          expect(flushed.outcome).toBe("completed");
          expect(requests.length).toBeGreaterThan(beforeFlush);

          // Every request of every run carried the agent's own text in its system prompt.
          expect(requests.filter((request) => !request.system.includes(SENTINEL))).toEqual([]);
          expect(requests.filter((request) => request.text.includes(MARKER))).toEqual([]);
          expect(network).not.toHaveBeenCalled();

          // No store, log or trace holds the text, though each holds the ordinary text or the markers.
          await restart();
          const leaked = findInSavedState(state.root, SENTINEL);
          expect(leaked.found).toEqual([]);
          const control = findInSavedState(state.root, CONTROL);
          expect(control.found.flatMap(({ forms }) => forms)).toEqual(
            expect.arrayContaining(["utf8", "zstd", "search-index"]),
          );
          // Trajectory files escape their compressed bytes, so only their own reader sees inside.
          const trajectories = sessionIds.map(
            (sessionId) =>
              readTrajectoryLogSync(room.storePath, sessionId)
                ?.records.map(readLogRecord)
                .join("\n") ?? "",
          );
          expect(trajectories.filter((trajectory) => trajectory.includes(SENTINEL))).toEqual([]);
          expect(trajectories[0]).toContain(CONTROL);
          expect(trajectories.every((trajectory) => trajectory.includes(MARKER))).toBe(true);
          const series = (await SessionManager.openAsync(room))
            .getEntries()
            .filter((saved) => JSON.stringify(saved).includes(MARKER));
          expect(series.length).toBeGreaterThan(0);
        } finally {
          for (const sessionId of sessionIds) {
            cleanupSessionResources(sessionId);
          }
          configureAiTransportHost(host);
          network.mockRestore();
          clearEmbeddedSessionPromptStates(sessionIds);
          await clearActivePluginRegistry();
        }
      },
    );
  },
);
