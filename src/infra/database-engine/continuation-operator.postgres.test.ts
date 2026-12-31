// A continue_work wake that belongs to a person, over a Gateway restart. Databases, workers,
// main-thread guard, custody boot, admission, reply admission and the notice queue are real; only
// the model is scripted. The SQLite pair runs the same scenarios.
import "../../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  admitModelTurn,
  completionConfig,
} from "../../agents/bash-tools.lifecycle.test-support.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { resolveContinuationRuntimeConfig } from "../../auto-reply/continuation/config.js";
import {
  resetContinuationWakesForTest,
  settleContinuationWakesForTest,
} from "../../auto-reply/continuation/continuation-wake.js";
import { runContinuationCustodyBoot } from "../../auto-reply/continuation/custody-boot.js";
import { resetContinuationCustodyProjection } from "../../auto-reply/continuation/custody/custody-projection.js";
import { listContinuationRecords } from "../../auto-reply/continuation/custody/custody-store.js";
import type { ContinueWorkRequest } from "../../auto-reply/continuation/types.js";
import {
  dispatchPendingContinuationWork,
  resetContinuationWorkDispatchForTests,
  scheduleContinuationWork,
} from "../../auto-reply/continuation/work-dispatch.js";
import { markPendingWorkFailed } from "../../auto-reply/continuation/work-store.js";
import { enqueuePendingWork } from "../../auto-reply/continuation/work-store.test-support.js";
import {
  CONTINUATION_WORK_OPERATOR_REFUSED_NOTICE,
  CONTINUATION_WORK_RETRY_EXHAUSTED_NOTICE,
} from "../../auto-reply/continuation/work-terminal-notice.js";
import { getReplyFromConfig } from "../../auto-reply/reply/get-reply.js";
import { captureRuntimeConfigAsyncReader } from "../../config/io.runtime.js";
import {
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { publishSystemEventStoreConfig } from "../../config/sessions/session-store-path.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { createContext } from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { deliverQueuedSessionDelivery } from "../../gateway/server-restart-sentinel.js";
import { prepareBundledDiscoveryMode } from "../../plugins/bundled-discovery-state.js";
import { setGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-snapshot.js";
import { createEmptyPluginMetadataSnapshot } from "../../plugins/plugin-metadata-empty.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { getActiveContinuationTurnContext } from "../../state/continuation-turn-context-store.js";
import {
  promoteActiveContinuationTurn,
  runWithAdoptedContinuationTurnContext,
  settleActiveContinuationTurn,
} from "../../state/continuation-turn-context.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { recoverPendingSessionDeliveries } from "../session-delivery-queue-recovery.js";
import { loadPendingSessionDeliveries } from "../session-delivery-queue-storage.js";
import { resetSystemEventsForTest } from "../system-events.js";
import * as databaseAdmission from "./admission-scope.js";
import {
  mixedAgentConnection,
  mixedAgentPairs,
  useMixedAgentPair,
} from "./mixed-agent.conformance.test-support.js";

// mock-isolation: Synthetic model decisions; admission, queue, custody and the notice stay real.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const runEmbeddedAgentMock = vi.mocked(runEmbeddedAgent);

const assertAllowed = databaseAdmission.assertEngineStoreExecutionAllowed;
databaseAdmission.installDatabaseProcessRole("gateway");

await Promise.all([
  import("../../auto-reply/dispatch.js"),
  import("../../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

/** Where a person talks to the session: a browser or CLI only, or a channel. */
const ROUTES = {
  web: (sessionKey: string) => ({ channel: "webchat", to: sessionKey }),
  channel: () => ({ channel: "discord", to: "channel:100", accountId: "team" }),
} as const;

describe.skipIf(!mixedAgentConnection)("a person's wake over a restart", () => {
  for (const { stateEngine, agentEngine } of mixedAgentPairs) {
    describe(`${stateEngine} state, ${agentEngine} agent`, () => {
      const pair = useMixedAgentPair(stateEngine, agentEngine);
      const refusedOpens: string[] = [];
      /** What the model was given, one entry per turn. */
      const prompts: string[] = [];
      let config: OpenClawConfig;
      let gateway: GatewayRequestContext;
      let sequence = 0;
      /** The model's visible answer; empty is a silent turn. */
      let answer = "";
      let sessionKey = "";

      beforeAll(() => {
        const configPath = process.env.OPENCLAW_CONFIG_PATH!;
        const base = completionConfig(path.join(pair.root, "workspace"));
        fs.writeFileSync(
          configPath,
          JSON.stringify({
            ...JSON.parse(fs.readFileSync(configPath, "utf8")),
            ...base,
            agents: {
              ...base.agents,
              defaults: { ...base.agents?.defaults, continuation: { enabled: true } },
            },
          }),
        );
        resetConfigRuntimeState();
      });
      beforeEach(async () => {
        vi.stubEnv("OPENCLAW_TEST_FAST", "0");
        vi.spyOn(databaseAdmission, "assertEngineStoreExecutionAllowed").mockImplementation(() => {
          try {
            assertAllowed();
          } catch (error) {
            refusedOpens.push(new Error("main-thread open", { cause: error }).stack ?? "");
            throw error;
          }
        });
        setActivePluginRegistry(createEmptyPluginRegistry());
        config = await captureRuntimeConfigAsyncReader()();
        (await prepareBundledDiscoveryMode())();
        setGatewayPluginMetadataSnapshot(createEmptyPluginMetadataSnapshot(), { config });
        publishSystemEventStoreConfig(config);
        setRuntimeConfigSnapshot(config);
        runEmbeddedAgentMock.mockImplementation(async (params: RunEmbeddedAgentParams) => {
          prompts.push(`${params.currentInboundContext?.text ?? ""}\n${params.prompt}`);
          await admitModelTurn(params);
          return await runWithAdoptedContinuationTurnContext(
            { agentId: "main", sessionKey: params.sessionKey!, turnRunId: params.runId },
            async () => {
              const adopted = getActiveContinuationTurnContext();
              if (adopted) {
                await promoteActiveContinuationTurn(adopted);
                await settleActiveContinuationTurn(adopted, { runTerminal: true });
              }
              return {
                payloads: answer ? [{ text: answer }] : [],
                meta: {
                  durationMs: 1,
                  terminalReply: answer
                    ? { disposition: "visible" as const, text: answer }
                    : { disposition: "silent" as const },
                },
              };
            },
          );
        });
        await startGateway();
      });
      afterEach(() => {
        killGateway();
        resetPluginRuntimeStateForTest();
        runEmbeddedAgentMock.mockReset();
        vi.restoreAllMocks();
        answer = "";
        prompts.length = 0;
        refusedOpens.length = 0;
      });

      /** The process ends: every timer, queue and custody handle in memory is gone. */
      function killGateway() {
        resetContinuationWorkDispatchForTests();
        resetContinuationWakesForTest();
        resetSystemEventsForTest();
        resetGatewayWorkAdmission();
        resetContinuationCustodyProjection();
      }
      /** A new Gateway starts: continuation custody first, then the notices still on their way. */
      async function startGateway() {
        gateway = createContext([], () => config);
        gateway.resolveGatewayContext = () => gateway;
        const boot = await runContinuationCustodyBoot({
          armedAt: Date.now(),
          resolveGatewayContext: () => gateway,
          whenSubagentRegistryActivated: async () => {},
        });
        await recoverPendingSessionDeliveries({
          deliver: (entry) => deliverQueuedSessionDelivery({ deps: {} as never, entry }),
          queueContext: captureOpenClawStateWorkerContext(),
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        });
        await settleContinuationWakesForTest();
        return boot.work;
      }
      async function openSession(where: keyof typeof ROUTES) {
        sessionKey = `agent:main:operator-${++sequence}`;
        await replaceSessionEntry(
          { agentId: "main", sessionKey },
          {
            sessionId: `operator-${sequence}`,
            lifecycleRevision: "original",
            updatedAt: Date.now(),
            delivery: normalizeSessionDeliveryState({ context: ROUTES[where](sessionKey) }),
          },
        );
      }
      async function elect(operatorContinuation: ContinueWorkRequest["operatorContinuation"]) {
        await expect(
          scheduleContinuationWork({
            sessionKey,
            chainState: {
              currentChainCount: 0,
              chainStartedAt: Date.now(),
              accumulatedChainTokens: 0,
            },
            request: { reason: "finish the report", delaySeconds: 0, operatorContinuation },
            config: { ...resolveContinuationRuntimeConfig(), minDelayMs: 0, defaultDelayMs: 0 },
          }),
        ).resolves.toMatchObject({ scheduled: true });
      }
      const record = async () =>
        (await listContinuationRecords({ ownerSessionKey: sessionKey, kinds: ["work"] }))[0];
      const owedNotices = async () =>
        (await loadPendingSessionDeliveries(captureOpenClawStateWorkerContext())).filter(
          (entry) => entry.sessionKey === sessionKey,
        );
      /** The person's next message in the same place. */
      const say = async (text: string, where: keyof typeof ROUTES) => {
        const { channel, to } = ROUTES[where](sessionKey);
        await getReplyFromConfig(
          {
            Body: text,
            BodyForAgent: text,
            BodyForCommands: text,
            Provider: channel,
            Surface: channel,
            OriginatingChannel: channel,
            OriginatingTo: to,
            From: to,
            To: to,
            SessionKey: sessionKey,
            AgentId: "main",
          },
          {},
          config,
        );
      };

      const shown = (notice: string) => prompts.map((prompt) => prompt.split(notice).length - 1);

      it("does not repeat a notice whose own turn had nowhere to send its answer", async () => {
        await openSession("web");
        // A wake's turn names no channel, so the session's route afterwards is not a real one.
        await elect(undefined);
        await dispatchPendingContinuationWork({ sessionKey });
        expect(prompts).toHaveLength(1);
        const work = await enqueuePendingWork({
          sessionKey,
          hop: 1,
          delayMs: 0,
          electedAt: Date.now(),
          dueAt: Date.now(),
          maxChainLength: 5,
        });
        await markPendingWorkFailed(work!, "the provider stayed away", {
          terminalNoticePending: "retry-exhausted",
        });
        answer = "I saw it";
        for (let start = 0; start < 3; start += 1) {
          killGateway();
          await startGateway();
        }
        expect(shown(CONTINUATION_WORK_RETRY_EXHAUSTED_NOTICE)).toEqual([0, 1]);
        expect(await owedNotices()).toEqual([]);
        expect(refusedOpens).toEqual([]);
      });

      it.for(["web", "channel"] as const)(
        "tells a %s session once that a wake with no saved record did not run",
        async (where) => {
          await openSession(where);
          // What an older build left: the wake is marked as a person's, and nothing says whose.
          await elect({
            operatorAuthority: {},
            assertCurrent: () => {},
            runWithRequester: (run) => run(),
            release: () => {},
          });
          killGateway();
          expect(await startGateway()).toMatchObject({ dispatched: 0, failed: 1 });
          expect(await record()).toMatchObject({
            status: "failed",
            failureReason: "Retained operator authority unavailable; wake refused.",
          });
          expect(await owedNotices()).toMatchObject([
            { text: CONTINUATION_WORK_OPERATOR_REFUSED_NOTICE },
          ]);
          // Another restart neither repeats the notice nor runs the model on it.
          killGateway();
          await startGateway();
          expect(await owedNotices()).toHaveLength(1);
          expect(prompts).toEqual([]);

          await say("are you there?", where);
          await say("and now?", where);
          expect(shown(CONTINUATION_WORK_OPERATOR_REFUSED_NOTICE)).toEqual([1, 0]);
          expect(prompts.join()).not.toContain("finish the report");
          expect(prompts.join()).not.toContain(CONTINUATION_WORK_RETRY_EXHAUSTED_NOTICE);
          expect(await owedNotices()).toEqual([]);
          expect(refusedOpens).toEqual([]);
        },
      );
    });
  }
});
