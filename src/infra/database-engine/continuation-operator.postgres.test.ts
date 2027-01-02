// A continue_work wake that belongs to a person, over a Gateway restart. Databases, workers,
// main-thread guard, custody boot, admission, reply admission and the notice queue are real; only
// the model is scripted. The SQLite pair runs the same scenarios.
import "../../test-utils/prepare-compiled-subprocesses.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/users.js";
import { readRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import {
  admitModelTurn,
  completionConfig,
} from "../../agents/bash-tools.lifecycle.test-support.js";
import { startAttemptContinuation } from "../../agents/command/attempt-execution.continuation.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import * as embeddedRuns from "../../agents/embedded-agent-runner/runs.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { captureScheduledOperatorSource } from "../../agents/operator-run-recovery-source.js";
import { createContinueDelegateTool } from "../../agents/tools/continue-delegate-tool.js";
import { createContinueWorkTool } from "../../agents/tools/continue-work-tool.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { resolveContinuationRuntimeConfig } from "../../auto-reply/continuation/config.js";
import {
  resetContinuationWakesForTest,
  settleContinuationWakesForTest,
} from "../../auto-reply/continuation/continuation-wake.js";
import { runContinuationCustodyBoot } from "../../auto-reply/continuation/custody-boot.js";
import { resetContinuationCustodyProjection } from "../../auto-reply/continuation/custody/custody-projection.js";
import {
  listContinuationRecords,
  updateContinuationRecords,
} from "../../auto-reply/continuation/custody/custody-store.js";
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
import { dispatchInboundMessage } from "../../auto-reply/dispatch.js";
import { dispatchLowLevelChannelReplyFromConfig } from "../../auto-reply/reply/dispatch-from-config.js";
import { getReplyFromConfig } from "../../auto-reply/reply/get-reply.js";
import { createReplyDispatcher } from "../../auto-reply/reply/reply-dispatcher.js";
import { createChannelAdmissionAudit } from "../../channels/message-access/admission-evidence.js";
import {
  createHostIngressFixture,
  ingressInput,
  ingressMessage,
} from "../../channels/message-access/host-ingress.test-support.js";
import { captureRuntimeConfigAsyncReader } from "../../config/io.runtime.js";
import {
  getRuntimeConfigSnapshot,
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { publishSystemEventStoreConfig } from "../../config/sessions/session-store-path.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CronAddOptions } from "../../cron/service/job-options.types.js";
import { captureAgentTurnPrincipal } from "../../gateway/agent-turn/principal.js";
import { captureGatewayAuthPolicy } from "../../gateway/auth-policy.js";
import { operatorRefusalText } from "../../gateway/operator-refusal.js";
import { prepareGatewayOperatorRunAuthority } from "../../gateway/operator-run-authority.js";
import {
  pairedOperator,
  persistDevices,
} from "../../gateway/operator-run-recovery.test-support.js";
import { buildGatewayCronService } from "../../gateway/server-cron.js";
import type { GatewayClient, GatewayRequestContext } from "../../gateway/server-methods/types.js";
import {
  createContext,
  createOperatorClient,
} from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { deliverQueuedSessionDelivery } from "../../gateway/server-restart-sentinel.js";
import { prepareBundledDiscoveryMode } from "../../plugins/bundled-discovery-state.js";
import { setGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-snapshot.js";
import { createEmptyPluginMetadataSnapshot } from "../../plugins/plugin-metadata-empty.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  getCanonicalGatewayContextResolver,
  getGatewayContextLifetime,
} from "../../plugins/runtime/gateway-context-binding.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { getSessionControllerOperation } from "../../sessions/session-controller.state.js";
import * as sessionSteer from "../../sessions/session-controller.steer.js";
import { getActiveContinuationTurnContext } from "../../state/continuation-turn-context-store.js";
import {
  promoteActiveContinuationTurn,
  runWithAdoptedContinuationTurnContext,
  settleActiveContinuationTurn,
} from "../../state/continuation-turn-context.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { resolveAuthenticatedDeviceTokenIdentity } from "../device-pairing-identity.js";
import { loadPairedDevicePairingStoreRecordReadOnly } from "../device-pairing-store-readonly.js";
import { removePairedDevice } from "../device-pairing.js";
import type { PairedDevice } from "../device-pairing.types.js";
import { GatewayOperatorAccessUnavailableError } from "../operator-authority-error.js";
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

/** One key per test: the no-op guard counts a session's wakes for as long as the process lives. */
let sequence = 0;

describe.skipIf(!mixedAgentConnection)("a person's wake over a restart", () => {
  for (const { stateEngine, agentEngine } of mixedAgentPairs) {
    describe(`${stateEngine} state, ${agentEngine} agent`, () => {
      const pair = useMixedAgentPair(stateEngine, agentEngine);
      const refusedOpens: string[] = [];
      /** What the model was given, one entry per turn. */
      const prompts: string[] = [];
      /** Whose authority each of those turns ran with. */
      const authorities: Array<AdmittedRunOperatorAuthority | undefined> = [];
      /** The next turn calls continue_work with this reason. */
      let electInTurn: string | undefined;
      /** The next turn calls continue_delegate with this task. */
      let delegateInTurn: string | undefined;
      /** Long enough to outlive the process; a test then brings the due time forward. */
      /** Longer than this file runs: what a test leaves waiting never comes due in a later one. */
      const LONG_DELAY = 7_200;
      let askedDelaySeconds = LONG_DELAY;
      /** Sees what the model was given before it decides what to do in that turn. */
      let whenAsked: ((prompt: string) => void) | undefined;
      /** What else happens while the next turns run. */
      let duringTurn: (() => Promise<unknown>) | undefined;
      /** Whether each turn's sender counted as an owner. */
      const owners: Array<boolean | undefined> = [];
      let config: OpenClawConfig;
      let gateway: GatewayRequestContext | undefined;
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
              defaults: {
                ...base.agents?.defaults,
                continuation: { enabled: true, minDelayMs: 1_000, maxDelayMs: 7_200_000 },
              },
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
          whenAsked?.(prompts.at(-1)!);
          await admitModelTurn(params);
          const operatorAuthority =
            readRunOperatorAuthority(params) ??
            getPluginRuntimeGatewayRequestScope()?.client?.internal?.operatorRunAuthority;
          authorities.push(operatorAuthority);
          owners.push(params.senderIsOwner);
          if (delegateInTurn) {
            const task = delegateInTurn;
            delegateInTurn = undefined;
            await withGatewayToolCallerIdentity(
              {
                agentId: "main",
                sessionKey,
                operatorAuthority,
                gatewayContextResolver: () => gateway,
              },
              () =>
                createContinueDelegateTool({
                  agentSessionKey: sessionKey,
                  runId: params.runId,
                }).execute("call-2", { task, delaySeconds: 300 }),
            );
          }
          await duringTurn?.();
          if (electInTurn) {
            const reason = electInTurn;
            electInTurn = undefined;
            await callContinueWork(reason, operatorAuthority, params.continueWorkOpts!);
          }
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
        setRuntimeConfigSnapshot(config);
        resetPluginRuntimeStateForTest();
        runEmbeddedAgentMock.mockReset();
        vi.restoreAllMocks();
        answer = "";
        prompts.length = 0;
        authorities.length = 0;
        owners.length = 0;
        delegateInTurn = undefined;
        electInTurn = undefined;
        duringTurn = undefined;
        whenAsked = undefined;
        askedDelaySeconds = LONG_DELAY;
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
      async function startGateway(readConfig: () => OpenClawConfig = () => config) {
        const instance = createContext([], readConfig);
        instance.resolveGatewayContext = () => (gateway === instance ? instance : undefined);
        gateway = instance;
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
      async function elect(request: Partial<ContinueWorkRequest> = {}) {
        await expect(
          scheduleContinuationWork({
            sessionKey,
            chainState: {
              currentChainCount: 0,
              chainStartedAt: Date.now(),
              accumulatedChainTokens: 0,
            },
            request: { reason: "finish the report", delaySeconds: 300, ...request },
            config: resolveContinuationRuntimeConfig(),
          }),
        ).resolves.toMatchObject({ scheduled: true });
      }
      /** The real tool, in a turn of `operatorAuthority`'s. */
      const callContinueWork = (
        reason: string,
        operatorAuthority: AdmittedRunOperatorAuthority | undefined,
        opts: Pick<Parameters<typeof createContinueWorkTool>[0], "requestContinuation">,
      ) =>
        withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey,
            operatorAuthority,
            gatewayContextResolver: () => gateway,
          },
          () =>
            createContinueWorkTool({ agentSessionKey: sessionKey, ...opts }).execute("call-1", {
              reason,
              delaySeconds: askedDelaySeconds,
            }),
        );
      async function electAs(operatorAuthority: AdmittedRunOperatorAuthority | undefined) {
        const requests: ContinueWorkRequest[] = [];
        await callContinueWork("finish the report", operatorAuthority, {
          requestContinuation: (request) => {
            requests.push(request);
          },
        });
        await elect(requests[0]);
      }
      /** In a turn whose request came in on `client`. */
      const inScopeOf = <T>(client: GatewayClient, run: () => T) =>
        withPluginRuntimeGatewayRequestScope(
          {
            client,
            context: gateway!,
            resolveGatewayContext: gateway!.resolveGatewayContext,
            isWebchatConnect: () => false,
          },
          run,
        );
      const signedIn = (change: Partial<GatewayClient>): GatewayClient => ({
        ...createOperatorClient({
          profileId: GATEWAY_OWNER_PROFILE_ID,
          scopes: ["operator.admin"],
        }),
        internal: { authenticatedOperator: true },
        ...change,
      });
      /** A person signed in to this Gateway with a paired device. */
      async function pairedPerson(name: string) {
        const device: PairedDevice = pairedOperator();
        const profile = databaseAdmission.withEngineStoreAdmission(() => {
          persistDevices(pair.root, [device], "both");
          return ensureProfileForEmail(`${name}@example.test`);
        });
        const client = createOperatorClient({ profileId: profile.id, scopes: ["operator.admin"] });
        client.connect.device = {
          id: device.deviceId,
          publicKey: device.publicKey,
          signature: "fixture-signature",
          signedAt: 1,
          nonce: "fixture-nonce",
        };
        client.internal = {
          authenticatedOperator: true,
          operatorDeviceScopeCeiling: ["operator.admin"],
          operatorDeviceTokenIdentity: resolveAuthenticatedDeviceTokenIdentity(
            await loadPairedDevicePairingStoreRecordReadOnly(device.deviceId),
            {
              role: "operator",
              publicKey: device.publicKey,
              token: device.tokens!.operator!.token,
              scopes: ["operator.admin"],
            },
          )!,
        };
        client.authPolicy = captureGatewayAuthPolicy(config, {
          role: "operator",
          authMethod: "token",
        });
        const captured = await prepareGatewayOperatorRunAuthority({
          client: captureAgentTurnPrincipal(client)!,
          context: gateway!,
          sourceAuthority: null,
        });
        return { profileId: profile.id, device, client, authority: captured!.authority };
      }
      const works = async () =>
        await listContinuationRecords({ ownerSessionKey: sessionKey, kinds: ["work"] });
      const delegates = async () =>
        (await listContinuationRecords({ ownerSessionKey: sessionKey })).filter(
          (saved) => saved.kind !== "work",
        );
      /** The wake asked for with this reason, or else the session's first. */
      const record = async (reason?: string) =>
        (await works()).find(
          (saved) => reason === undefined || saved.stateJson.includes(JSON.stringify(reason)),
        );
      const turnEnded = (reason?: string) =>
        vi.waitFor(
          async () => expect((await record(reason))?.stateJson).toContain("anchorFinalizedAt"),
          { timeout: 20_000 },
        );
      const makeDue = (reason?: string) =>
        rewriteRecord((state) => ({ ...state, dueAt: Date.now() }), reason);
      async function rewriteRecord(
        rewrite: (state: Record<string, unknown>) => Record<string, unknown>,
        reason?: string,
      ) {
        await rewriteSaved((await record(reason))!, rewrite);
      }
      async function rewriteSaved(
        saved: NonNullable<Awaited<ReturnType<typeof record>>>,
        rewrite: (state: Record<string, unknown>) => Record<string, unknown>,
      ) {
        const state = rewrite(JSON.parse(saved.stateJson) as Record<string, unknown>);
        await expect(
          updateContinuationRecords(
            [
              {
                recordId: saved.recordId,
                ownerSessionKey: sessionKey,
                expectedRevision: saved.revision,
                patch: {
                  stateJson: JSON.stringify(state),
                  dueAt: state.dueAt as number,
                  updatedAt: Date.now(),
                },
              },
            ],
            { now: Date.now() },
          ),
        ).resolves.toMatchObject({ outcome: "applied" });
      }
      const owedNotices = async () =>
        (await loadPendingSessionDeliveries(captureOpenClawStateWorkerContext())).filter(
          (entry) => entry.sessionKey === sessionKey,
        );
      /** The person's next message in the same place. */
      const say = async (text: string, where: keyof typeof ROUTES, cfg = config) => {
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
          cfg,
        );
      };

      const ORDINARY = { elector: { kind: "ordinary" } } satisfies Partial<ContinueWorkRequest>;
      const shown = (notice: string) => prompts.map((prompt) => prompt.split(notice).length - 1);

      it("does not repeat a notice whose own turn had nowhere to send its answer", async () => {
        await openSession("web");
        // A wake's turn names no channel, so the session's route afterwards is not a real one.
        await elect(ORDINARY);
        await makeDue();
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

      /** Refused for `reason`: no model run, and one notice the session reads once. */
      async function expectRefused(reason: string, expected = { prompts: 0 }) {
        expect(await record()).toMatchObject({ status: "failed", failureReason: reason });
        expect(prompts).toHaveLength(expected.prompts);
        expect(await owedNotices()).toMatchObject([
          { text: CONTINUATION_WORK_OPERATOR_REFUSED_NOTICE },
        ]);
        await say("are you there?", "web");
        await say("and now?", "web");
        expect(shown(CONTINUATION_WORK_OPERATOR_REFUSED_NOTICE).slice(expected.prompts)).toEqual([
          1, 0,
        ]);
        expect(prompts.slice(expected.prompts).join("\n")).not.toContain("finish the report");
        expect(await owedNotices()).toEqual([]);
        expect(refusedOpens).toEqual([]);
      }

      const NO_AUTHORITY = "Retained operator authority unavailable; wake refused.";
      const ORIGIN_UNKNOWN = "The record does not say who asked for this wake; it was not run.";
      const HOW = ["the tool", "a bracket"] as const;
      const RESTART = ["in the same process", "after a restart"] as const;

      /** The next turn asks for a wake, with the real tool or in its answer. */
      function nextTurnAsks(how: (typeof HOW)[number]) {
        if (how === "the tool") {
          electInTurn = "finish the report";
        } else {
          answer = `More to do.\nCONTINUE_WORK:${askedDelaySeconds}`;
        }
      }
      /** An `agent` command's turn, started as its ingress does. */
      async function commandTurn(
        how: (typeof HOW)[number],
        opts: Partial<Parameters<typeof startAttemptContinuation>[0]["opts"]>,
        inScope: <T>(run: () => T) => T = (run) => run(),
      ) {
        const attempt = startAttemptContinuation({
          cfg: config,
          sessionEntry: undefined,
          sessionId: `operator-${sequence}`,
          sessionKey,
          sessionAgentId: "main",
          sessionFile: path.join(pair.root, "unused.jsonl"),
          workspaceDir: pair.root,
          agentDir: pair.root,
          modelOverride: "scripted",
          timeoutMs: 60_000,
          runId: `command-${sequence}`,
          opts: { message: "go on", ...opts },
          runContext: {},
          messageChannel: undefined,
          storePath: resolveSessionStorePathCore(config.session?.store, { agentId: "main" }),
        });
        const { continueWorkOpts } = attempt.runOpts("scripted", undefined, "go on");
        await inScope(() =>
          attempt.run(async () => {
            if (how === "the tool") {
              await callContinueWork(
                "finish the report",
                opts.operatorAuthority,
                continueWorkOpts!,
              );
            }
            return {
              payloads: [
                {
                  text: how === "the tool" ? "Done." : `More.\nCONTINUE_WORK:${askedDelaySeconds}`,
                },
              ],
              meta: { durationMs: 1 },
            };
          }),
        );
      }
      async function discordTurn(senderId: string, sender = {}) {
        await discordMessage(await openRoom(["900"]), senderId, "finish the report", sender);
      }
      /** A Gateway where these Discord senders are command owners. */
      async function openRoom(ownerIds: readonly string[]) {
        const owned = {
          ...config,
          commands: { ownerAllowFrom: ownerIds.map((id) => `discord:${id}`) },
          messages: { queue: { mode: "collect" } },
        } satisfies OpenClawConfig;
        setRuntimeConfigSnapshot(owned);
        killGateway();
        await startGateway(() => getRuntimeConfigSnapshot() ?? owned);
        return owned;
      }
      /** One message through the channel's real ingress, and the turn it gets or waits for. */
      async function discordMessage(
        owned: OpenClawConfig,
        senderId: string,
        about: string,
        sender = {},
        how: { asserted?: boolean; queues?: boolean } = {},
      ) {
        const host = createHostIngressFixture("discord", owned, {
          channelAdmissionAudit: gateway?.channelAdmissionAudit,
          resolveGatewayContext: () => gateway,
        });
        const message = ingressMessage("discord", sessionKey, senderId, {
          accountId: "team",
          messageId: randomUUID(),
          message: { rawBody: `please ${about} later` },
          sender: { id: senderId, ...sender },
        });
        const channelIngress = await host.ingress.resolveStable(
          ingressInput(message, {
            identity: { authentication: how.asserted ? "asserted" : "verified" },
            dmPolicy: "allowlist",
            allowFrom: ["900", "901", "902"],
          }),
        );
        await dispatchInboundMessage({
          ctx: host.buildContext({ ...message, channelIngress }),
          cfg: owned,
          dispatcher: createReplyDispatcher({ deliver: async () => {} }),
          // A channel plugin's own dispatch may wait in the queue; the default one waits its turn.
          ...(how.queues
            ? { dispatchReplyFromConfig: dispatchLowLevelChannelReplyFromConfig }
            : {}),
        });
      }
      const internalTurn = (InternalTurnSource: "heartbeat" | "cron" | "event") =>
        getReplyFromConfig(
          {
            Body: "tick",
            BodyForAgent: "tick",
            BodyForCommands: "tick",
            InternalTurnSource,
            From: "system",
            To: "agent",
            SessionKey: sessionKey,
            AgentId: "main",
          },
          {},
          config,
        );
      const chatTurn = (person: Awaited<ReturnType<typeof pairedPerson>>) =>
        inScopeOf(person.client, () =>
          getReplyFromConfig(
            {
              Body: "go on",
              BodyForAgent: "go on",
              BodyForCommands: "go on",
              Provider: "webchat",
              Surface: "webchat",
              OriginatingChannel: "webchat",
              OriginatingTo: sessionKey,
              From: sessionKey,
              To: sessionKey,
              SessionKey: sessionKey,
              AgentId: "main",
              TypedInChatWindow: true,
              GatewayClientScopes: ["operator.admin"],
            },
            { operatorAuthority: person.authority } as never,
            config,
          ),
        );

      type Ran = { as: "nobody" | "ada" | "the Discord owner" };
      type Ended = { refused: string | RegExp };
      /** One way in: what asks, what changes before the wake is due, and how the wake ends. */
      type Case = {
        where: keyof typeof ROUTES;
        ask: (how: (typeof HOW)[number]) => Promise<(() => Promise<void> | void) | void>;
        ends: Ran | Ended;
      };
      /** On the Gateway, with nobody connected. */
      const inGateway = <T>(run: () => T) =>
        withPluginRuntimeGatewayContextResolver(gateway!.resolveGatewayContext, run);
      const signInEnded = `Retained operator authority revoked: ${operatorRefusalText("sign-in-ended")}`;
      const remove = (person: Awaited<ReturnType<typeof pairedPerson>>) => async () => {
        await removePairedDevice(person.device.deviceId, pair.root);
      };
      const CASES: Record<string, Case> = {
        "a person in a chat window": {
          where: "web",
          ask: async (how) => {
            const person = await pairedPerson("ada");
            nextTurnAsks(how);
            await chatTurn(person);
          },
          ends: { as: "ada" },
        },
        "a person in a chat window whose device is then removed": {
          where: "web",
          ask: async (how) => {
            const person = await pairedPerson("ada");
            nextTurnAsks(how);
            await chatTurn(person);
            return remove(person);
          },
          ends: { refused: signInEnded },
        },
        "a person's agent command while its connection is open": {
          where: "web",
          ask: async (how) => {
            const { authority } = await pairedPerson("ada");
            await commandTurn(how, { operatorAuthority: authority }, (run) =>
              inScopeOf(
                signedIn({
                  internal: { authenticatedOperator: true, operatorRunAuthority: authority },
                }),
                run,
              ),
            );
          },
          ends: { as: "ada" },
        },
        "a person's agent command whose connection has gone": {
          where: "web",
          ask: async (how) => {
            const { authority } = await pairedPerson("ada");
            await commandTurn(how, { operatorAuthority: authority }, inGateway);
          },
          ends: { as: "ada" },
        },
        "a person's agent command whose device is then removed": {
          where: "web",
          ask: async (how) => {
            const person = await pairedPerson("ada");
            await commandTurn(how, { operatorAuthority: person.authority }, inGateway);
            return remove(person);
          },
          ends: { refused: signInEnded },
        },
        "an agent command of the Gateway's own": {
          where: "web",
          ask: (how) => commandTurn(how, { workElector: { kind: "ordinary" } }),
          ends: { as: "nobody" },
        },
        "an agent command nobody vouched for": {
          where: "web",
          ask: (how) => commandTurn(how, {}),
          ends: { refused: ORIGIN_UNKNOWN },
        },
        "a person in a chat window who lost their sign-in meanwhile": {
          where: "web",
          ask: async (how) => {
            nextTurnAsks(how);
            await inScopeOf(signedIn({ invalidated: true }), () => say("go on later", "web"));
          },
          ends: { refused: NO_AUTHORITY },
        },
        "the Discord owner": {
          where: "channel",
          ask: async (how) => {
            nextTurnAsks(how);
            await discordTurn("900");
          },
          ends: { as: "the Discord owner" },
        },
        "the Discord owner who is then removed": {
          where: "channel",
          ask: async (how) => {
            nextTurnAsks(how);
            await discordTurn("900");
            return () => setRuntimeConfigSnapshot(config);
          },
          ends: {
            // The custody of this process and a saved record name the refused work differently.
            refused: /revoked: .*Your channel account is no longer listed as a Gateway owner\./u,
          },
        },
        "someone on Discord who owns nothing": {
          where: "channel",
          ask: async (how) => {
            nextTurnAsks(how);
            await discordTurn("901");
          },
          ends: { as: "nobody" },
        },
        "another bot on Discord": {
          where: "channel",
          ask: async (how) => {
            nextTurnAsks(how);
            await discordTurn("901", { isBot: true });
          },
          ends: { as: "nobody" },
        },
        "a heartbeat": {
          where: "web",
          ask: async (how) => {
            nextTurnAsks(how);
            await internalTurn("heartbeat");
          },
          ends: { as: "nobody" },
        },
        "a system event": {
          where: "web",
          ask: async (how) => {
            nextTurnAsks(how);
            await internalTurn("event");
          },
          ends: { as: "nobody" },
        },
      };

      const ranAs = () =>
        authorities
          .slice(-1)
          .map((authority) =>
            authority?.channelOwner
              ? "the Discord owner"
              : authority
                ? authority.scopes.length > 0 && "ada"
                : "nobody",
          )[0];

      /**
       * Lets the saved wake come due, and expects it to run once as `ends` says, or not at all. In
       * the same process its own timer fires; after a restart the new Gateway finds it.
       */
      async function expectEnds(ends: Ran | Ended, when: (typeof RESTART)[number], before: number) {
        if (when === "after a restart") {
          const current = getRuntimeConfigSnapshot() ?? config;
          await makeDue();
          expect(await startGateway(() => current)).toMatchObject(
            "as" in ends ? { dispatched: 1, failed: 0 } : { dispatched: 0 },
          );
        } else {
          await vi.waitFor(
            async () => expect((await record())?.status).toMatch(/succeeded|failed/u),
            { timeout: 20_000 },
          );
          await settleContinuationWakesForTest();
        }
        if ("as" in ends) {
          expect(await record()).toMatchObject({ status: "succeeded" });
          expect(prompts).toHaveLength(before + 1);
          expect(ranAs()).toBe(ends.as);
          // Ordinary agent tools, without owner authority.
          expect(owners.at(-1) === true).toBe(false);
          expect(await owedNotices()).toEqual([]);
        } else {
          const ended = await record();
          expect(ended?.status).toBe("failed");
          expect(ended?.failureReason).toMatch(ends.refused);
          expect(prompts).toHaveLength(before);
          const owed = await owedNotices();
          expect(owed).toHaveLength(1);
          const notice = (owed[0] as { text: string }).text;
          // The session reads it once, with its next turn; the work itself never reaches the model.
          await say("are you there?", "web");
          await say("and now?", "web");
          expect(shown(notice.split("\n")[0]!).slice(before)).toEqual([1, 0]);
          expect(prompts.slice(before).join("\n").split("finish the report").length - 1).toBe(
            ends.refused === ORIGIN_UNKNOWN && notice.includes("finish the report") ? 1 : 0,
          );
          expect(await owedNotices()).toEqual([]);
        }
        expect(refusedOpens).toEqual([]);
      }

      it.for(
        Object.keys(CASES).flatMap((who) =>
          HOW.flatMap((how) => RESTART.map((when) => [who, how, when] as const)),
        ),
      )("decides the wake of %s, asked with %s, %s", async ([who, how, when]) => {
        const { where, ask, ends } = CASES[who]!;
        await openSession(where);
        askedDelaySeconds = when === "after a restart" ? LONG_DELAY : 2;
        const change = await ask(how);
        electInTurn = undefined;
        answer = "";
        const before = prompts.length;
        await turnEnded();
        if (when === "after a restart") {
          killGateway();
        }
        await change?.();
        await expectEnds(ends, when, before);
      });

      it.for(
        [
          ["someone on Discord who owns nothing", "nobody"],
          ["a person in a chat window", "ada"],
          ["the Discord owner", "the Discord owner"],
        ].flatMap(([who, as]) => HOW.map((how) => [who!, as!, how] as const)),
      )(
        "keeps the wakes of %s theirs (%s) along a chain with restarts between, asked with %s",
        async ([who, as, how]) => {
          const { where, ask } = CASES[who]!;
          await openSession(where);
          await ask(how);
          const current = getRuntimeConfigSnapshot() ?? config;
          for (const hop of [2, 3]) {
            electInTurn = undefined;
            answer = "";
            const due = (await works()).find((saved) => saved.status === "queued")!;
            await vi.waitFor(
              async () =>
                expect(
                  (await works()).find((saved) => saved.recordId === due.recordId)?.stateJson,
                ).toContain("anchorFinalizedAt"),
              { timeout: 20_000 },
            );
            killGateway();
            await rewriteSaved(
              (await works()).find((saved) => saved.recordId === due.recordId)!,
              (state) => ({ ...state, dueAt: Date.now() }),
            );
            nextTurnAsks(how);
            expect(await startGateway(() => current)).toMatchObject({ dispatched: 1, failed: 0 });
            expect(prompts).toHaveLength(hop);
            expect(ranAs()).toBe(as);
            const next = (await works()).filter((saved) => saved.status === "queued");
            expect(next).toHaveLength(1);
            expect(JSON.parse(next[0]!.stateJson)).toMatchObject(
              as === "nobody" ? { ordinary: true } : { operatorAuthorityRequired: true },
            );
          }
          expect(await owedNotices()).toEqual([]);
          expect(refusedOpens).toEqual([]);
        },
      );

      describe("messages that waited for a running turn", () => {
        /** More messages of one sender than the admission evidence of one turn can hold. */
        const MANY = 17;
        /** As with `logging.audit.executionIdentity`: each message carries proof of its sender. */
        const audit = createChannelAdmissionAudit({ enabled: true });
        const ownerRemoved = /revoked: .*Your channel account is no longer listed/u;
        const times = (senderId: string, count: number) =>
          Array.from({ length: count }, () => senderId);

        /**
         * These senders write while someone's turn is running, so the real queue decides who
         * shares the turn after it. The turn that answers the message numbered `asking` asks for
         * the wake. Gives back which messages each of the later turns answered.
         */
        async function answerAfterTurn(
          how: (typeof HOW)[number],
          ownerIds: readonly string[],
          senderIds: ReadonlyArray<string | undefined>,
          asking: number,
          asserted = false,
        ) {
          const about = (index: number) => `see to matter number ${index} of them`;
          const room = await openRoom(ownerIds);
          gateway!.channelAdmissionAudit = audit;
          const waiting: Array<Promise<unknown>> = [];
          const atWork = Promise.withResolvers<void>();
          const arrived = Promise.withResolvers<void>();
          duringTurn = () => {
            duringTurn = undefined;
            atWork.resolve();
            return arrived.promise;
          };
          const running = inGateway(() => discordMessage(room, "901", "wait for the others"));
          await atWork.promise;
          // Sent from outside the running turn, as the Gateway's channels do.
          for (const [index, senderId] of senderIds.entries()) {
            waiting.push(
              senderId === undefined
                ? inGateway(() => say(`please ${about(index)} later`, "channel", room))
                : inGateway(() =>
                    discordMessage(room, senderId, about(index), {}, { asserted, queues: true }),
                  ),
            );
            await sleep(60);
          }
          whenAsked = (prompt) => {
            answer = "";
            if (prompt.includes(about(asking))) {
              nextTurnAsks(how);
            }
          };
          arrived.resolve();
          await running;
          await Promise.all(waiting);
          await vi.waitFor(
            () => {
              for (const index of senderIds.keys()) {
                expect(prompts.join("\n")).toContain(about(index));
              }
            },
            { timeout: 20_000 },
          );
          await turnEnded();
          await vi.waitFor(
            () => expect(getSessionControllerOperation(sessionKey)).toBeUndefined(),
            {
              timeout: 20_000,
            },
          );
          whenAsked = undefined;
          electInTurn = undefined;
          answer = "";
          return prompts
            .slice(1)
            .map((prompt) =>
              [...senderIds.keys()].filter((index) => prompt.includes(about(index))),
            );
        }
        const all = (count: number) => [Array.from({ length: count }, (_, index) => index)];

        /** Who writes, who asks, which turns that makes, and how the wake then ends. */
        const WAITED: Record<
          string,
          {
            owners?: string[];
            senders: Array<string | undefined>;
            asking: number;
            /** The channel only asserts who writes; the owner then has no authority of their own. */
            asserted?: true;
            turns: number[][];
            remove?: true;
            ends: Ran | Ended;
          }
        > = {
          "an owner who wrote before someone else, and is then removed": {
            senders: ["900", "902"],
            asking: 0,
            turns: [[0], [1]],
            remove: true,
            ends: { refused: ownerRemoved },
          },
          "an owner who wrote after someone else, and is then removed": {
            senders: ["902", "900"],
            asking: 1,
            turns: [[0], [1]],
            remove: true,
            ends: { refused: ownerRemoved },
          },
          "an owner who wrote beside someone else": {
            senders: ["900", "902"],
            asking: 0,
            turns: [[0], [1]],
            ends: { as: "the Discord owner" },
          },
          "someone who wrote beside an owner who is then removed": {
            senders: ["900", "902"],
            asking: 1,
            turns: [[0], [1]],
            remove: true,
            ends: { as: "nobody" },
          },
          "one of two people who own nothing": {
            senders: ["902", "901"],
            asking: 1,
            turns: [[0], [1]],
            ends: { as: "nobody" },
          },
          "one of two owners who are then removed": {
            owners: ["900", "902"],
            senders: ["900", "902"],
            asking: 1,
            turns: [[0], [1]],
            remove: true,
            ends: { refused: ownerRemoved },
          },
          "an unknown sender beside an owner": {
            senders: ["900", undefined],
            asking: 1,
            turns: [[0], [1]],
            ends: { refused: ORIGIN_UNKNOWN },
          },
          "an owner who wrote twice, and is then removed": {
            senders: times("900", 2),
            asking: 0,
            turns: [[0], [1]],
            remove: true,
            ends: { refused: ownerRemoved },
          },
          "an asserted owner who wrote beside someone else, and is then removed": {
            senders: ["900", "902"],
            asking: 0,
            asserted: true,
            turns: [[0], [1]],
            remove: true,
            ends: { refused: ownerRemoved },
          },
          "an asserted owner who wrote twice, and is then removed": {
            senders: times("900", 2),
            asking: 0,
            asserted: true,
            turns: all(2),
            remove: true,
            ends: { refused: ownerRemoved },
          },
          "an asserted owner who wrote many times, and is then removed": {
            senders: times("900", MANY),
            asking: 0,
            asserted: true,
            turns: all(MANY),
            remove: true,
            ends: { refused: ownerRemoved },
          },
          "an asserted owner who wrote many times": {
            senders: times("900", MANY),
            asking: 0,
            asserted: true,
            turns: all(MANY),
            ends: { as: "nobody" },
          },
          "someone who owns nothing and wrote many times": {
            senders: times("902", MANY),
            asking: 0,
            turns: all(MANY),
            ends: { as: "nobody" },
          },
        };
        it.for(
          Object.keys(WAITED).flatMap((who) =>
            HOW.flatMap((how) => RESTART.map((when) => [who, how, when] as const)),
          ),
        )("decides the wake of %s, asked with %s, %s", async ([who, how, when]) => {
          const {
            owners: ownerIds = ["900"],
            senders,
            asking,
            asserted,
            turns,
            remove: isRemoved,
            ends,
          } = WAITED[who]!;
          await openSession("channel");
          askedDelaySeconds = when === "after a restart" ? LONG_DELAY : 5;
          expect(await answerAfterTurn(how, ownerIds, senders, asking, asserted)).toEqual(turns);
          const before = prompts.length;
          if (when === "after a restart") {
            killGateway();
          }
          if (isRemoved) {
            setRuntimeConfigSnapshot(config);
          }
          await expectEnds(ends, when, before);
        });

        it.for(HOW)(
          "keeps the next hop tied to an owner who wrote many times, asked with %s",
          async (how) => {
            await openSession("channel");
            await answerAfterTurn(how, ["900"], times("900", MANY), 0, true);
            const current = getRuntimeConfigSnapshot()!;
            killGateway();
            await makeDue();
            nextTurnAsks(how);
            const before = prompts.length;
            expect(await startGateway(() => current)).toMatchObject({ dispatched: 1, failed: 0 });
            electInTurn = undefined;
            answer = "";
            expect(prompts).toHaveLength(before + 1);
            expect(owners.at(-1) === true).toBe(false);
            const next = (await works()).filter((saved) => saved.status === "queued");
            expect(next).toHaveLength(1);
            killGateway();
            setRuntimeConfigSnapshot(config);
            await rewriteSaved(next[0]!, (state) => ({ ...state, dueAt: Date.now() }));
            expect(await startGateway()).toMatchObject({ dispatched: 0 });
            expect(prompts).toHaveLength(before + 1);
            const ended = (await works()).find((saved) => saved.recordId === next[0]!.recordId);
            expect(ended?.failureReason).toMatch(ownerRemoved);
            expect(await owedNotices()).toHaveLength(1);
          },
        );

        it("keeps the delegate of such a wake tied to the owner", async () => {
          await openSession("channel");
          await answerAfterTurn("the tool", ["900"], times("900", MANY), 0, true);
          const current = getRuntimeConfigSnapshot()!;
          killGateway();
          await makeDue();
          delegateInTurn = "check the sources";
          expect(await startGateway(() => current)).toMatchObject({ dispatched: 1, failed: 0 });
          const saved = (await delegates())[0]?.stateJson;
          expect(saved).toContain('"kind":"start-only"');
          expect(saved).toContain('"senderId":"900"');
        });
      });

      const LOST = [
        ["whose sign-in was invalidated", { invalidated: true }],
        ["whose connection has closed", { connectionSignal: AbortSignal.abort() }],
        [
          "on a shared token of no known generation",
          {
            authenticatedUserId: undefined,
            authenticatedUserProfile: undefined,
            usesSharedGatewayAuth: true,
            internal: { authenticatedOperator: true, operatorRoleActor: { kind: "system" } },
          },
        ],
      ] satisfies Array<[string, Partial<GatewayClient>]>;

      it.for(LOST)(
        "never takes a wake for ordinary from a person %s: after a restart it is refused",
        async ([, change]) => {
          await openSession("web");
          await inScopeOf(signedIn(change), () => electAs(undefined));
          killGateway();
          await makeDue();
          delegateInTurn = "check the sources";
          expect(await startGateway()).toMatchObject({ dispatched: 0, failed: 1 });
          delegateInTurn = undefined;
          await expectRefused(NO_AUTHORITY);
          expect(await delegates()).toEqual([]);
        },
      );

      it("hands an ordinary wake's delegate on as ordinary", async () => {
        await openSession("channel");
        await CASES["someone on Discord who owns nothing"]!.ask("the tool");
        await turnEnded();
        killGateway();
        await makeDue();
        delegateInTurn = "check the sources";
        expect(await startGateway()).toMatchObject({ dispatched: 1, failed: 0 });
        expect((await delegates())[0]?.stateJson).toContain('"kind":"ordinary"');
        expect(refusedOpens).toEqual([]);
      });

      it("ends the waiting wakes of an older build once, with a notice each", async () => {
        await openSession("channel");
        const reasons = ["finish the report", "water the plants", "call the\n[garage]   back"];
        for (const reason of reasons) {
          // An older build saved an ordinary wake and a lost person's in the same way: unmarked.
          await elect({ ...ORDINARY, reason });
          await rewriteRecord(({ ordinary: _unmarked, ...state }) => state, reason);
        }
        killGateway();
        // At the start, due or not.
        await startGateway();
        expect((await works()).map(({ status, failureReason }) => [status, failureReason])).toEqual(
          reasons.map(() => ["failed", ORIGIN_UNKNOWN]),
        );
        expect(prompts).toEqual([]);
        expect(await owedNotices()).toHaveLength(3);
        killGateway();
        await startGateway();
        expect(await owedNotices()).toHaveLength(3);
        expect(prompts).toEqual([]);

        // The next turn reads all of them, and its own request is a fresh wake.
        nextTurnAsks("the tool");
        electInTurn = "finish the report again";
        await discordTurn("901");
        expect(prompts).toHaveLength(1);
        for (const named of ["finish the report", "water the plants", "call the [garage] back"]) {
          expect(prompts[0]).toContain(`with the reason ${JSON.stringify(named)}`);
        }
        expect(shown("call continue_work again")).toEqual([3]);
        await turnEnded("finish the report again");
        killGateway();
        await makeDue("finish the report again");
        expect(await startGateway()).toMatchObject({ dispatched: 1, failed: 0 });
        expect(shown("call continue_work again")).toEqual([3, 0]);
        expect((await works()).map(({ status }) => status).toSorted()).toEqual([
          "failed",
          "failed",
          "failed",
          "succeeded",
        ]);
        expect(await owedNotices()).toEqual([]);
        expect(refusedOpens).toEqual([]);
      });

      it("never runs the wake of a producer that forgot to say who asked", async () => {
        await openSession("web");
        await elect();
        await makeDue();
        expect(await dispatchPendingContinuationWork({ sessionKey })).toMatchObject({
          dispatched: 0,
          failed: 1,
        });
        expect(await record()).toMatchObject({ status: "failed", failureReason: ORIGIN_UNKNOWN });
        expect(prompts).toEqual([]);
        expect(await owedNotices()).toHaveLength(1);
      });

      it.for([
        ["an ordinary wake", "succeeded", true],
        ["an unmarked wake", "failed", false],
        ["the wake of a person whose device was removed", "failed", false],
        ["the wake of a person who still has access", "succeeded", false],
      ] as const)(
        "lets only an ordinary wake join a running turn: %s",
        async ([whose, status, joins]) => {
          await openSession("channel");
          const person = whose.includes("person") ? await pairedPerson("ada") : undefined;
          if (person) {
            await electAs(person.authority);
          } else {
            await elect(ORDINARY);
          }
          if (whose === "an unmarked wake") {
            await rewriteRecord(({ ordinary: _unmarked, ...state }) => state);
          }
          if (whose.includes("removed")) {
            await remove(person!)();
          }
          await makeDue();
          vi.spyOn(embeddedRuns, "isEmbeddedAgentRunHandleActive").mockReturnValue(true);
          const steered = vi
            .spyOn(sessionSteer, "steerSessionControllerOperation")
            .mockResolvedValue({ status: "accepted" } as never);
          duringTurn = async () => {
            duringTurn = undefined;
            await dispatchPendingContinuationWork({ sessionKey });
          };
          await say("good morning", "channel");
          expect(
            steered.mock.calls.map(([{ text }]) => text.includes("finish the report")),
          ).toEqual(joins ? [true] : []);
          expect(prompts[0]).not.toContain("finish the report");
          await vi.waitFor(async () => expect(await record()).toMatchObject({ status }), {
            timeout: 20_000,
          });
          if (!joins) {
            // A turn of its own, as the person who asked, or none at all.
            expect(authorities.slice(1).map((authority) => authority?.profileId)).toEqual(
              status === "succeeded" ? [person!.profileId] : [],
            );
          }
          expect(refusedOpens).toEqual([]);
        },
      );

      /** One due job of the real scheduler, in the session that then asks for a wake. */
      async function runJob(whose: string, how: (typeof HOW)[number]) {
        await openSession("web");
        let scheduled: OpenClawConfig = config;
        const options: CronAddOptions = {};
        if (whose === "a job made for a person, whose role bounds it") {
          scheduled = {
            ...config,
            gateway: {
              ...config.gateway,
              roles: {
                default: "runner",
                definitions: {
                  runner: {
                    scopes: ["operator.sessions.write"],
                    agents: "*",
                    sessions: { others: "write" },
                  },
                },
              },
            },
          };
          const { id } = databaseAdmission.withEngineStoreAdmission(() =>
            ensureProfileForEmail("ada@example.test"),
          );
          options.createdActor = { type: "human", source: "profile", id };
        } else if (whose === "a job that kept a person's sign-in") {
          options.operatorSource = captureScheduledOperatorSource({
            authority: (await pairedPerson("ada")).authority,
            agentId: "main",
            independent: true,
            sourceRunId: "made-the-job",
          });
        }
        setRuntimeConfigSnapshot(scheduled);
        killGateway();
        await startGateway(() => scheduled);
        const { cron } = buildGatewayCronService({
          scheduler: createTestGatewayScheduler("fake-timers"),
          storePath: path.join(pair.root, "cron", `${sequence}.json`),
          cfg: scheduled,
          deps: {} as never,
          broadcast: () => {},
          env: { ...process.env, OPENCLAW_SKIP_CRON: "0" },
          resolveGatewayContext: () => gateway,
        });
        gateway!.cron = cron;
        try {
          await cron.start();
          nextTurnAsks(how);
          await cron.add(
            {
              name: "write the report",
              enabled: true,
              schedule: { kind: "at", at: new Date(Date.now() + 1_000).toISOString() },
              sessionTarget: `session:${sessionKey}`,
              wakeMode: "now",
              payload: { kind: "agentTurn", message: "write the report" },
              delivery: { mode: "none" },
            },
            options,
          );
          await vi.waitFor(() => expect(prompts).toHaveLength(1), { timeout: 30_000 });
          await turnEnded();
        } finally {
          cron.stop();
        }
        electInTurn = undefined;
        answer = "";
      }

      it.for(
        (
          [
            ["a plain job", { ordinary: true }, { as: "nobody" }],
            [
              "a job made for a person, whose role bounds it",
              { operatorAuthorityRequired: true },
              { refused: NO_AUTHORITY },
            ],
            [
              "a job that kept a person's sign-in",
              { operatorAuthorityRequired: true, operatorGrant: {} },
              { as: "ada" },
            ],
          ] as const
        ).flatMap(([whose, saved, ends]) =>
          HOW.flatMap((how) => RESTART.map((when) => [whose, saved, ends, how, when] as const)),
        ),
      )(
        "lets the scheduler say whose %s is: saves %o, ends %o, asked with %s, %s",
        async ([whose, saved, ends, how, when]) => {
          askedDelaySeconds = when === "after a restart" ? LONG_DELAY : 2;
          await runJob(whose, how);
          const state = JSON.parse((await record())!.stateJson) as Record<string, unknown>;
          expect(state).toMatchObject(saved);
          for (const key of ["ordinary", "operatorAuthorityRequired", "operatorGrant"]) {
            expect(key in state, key).toBe(key in saved);
          }
          if (when === "after a restart") {
            killGateway();
          }
          await expectEnds(ends, when, 1);
        },
      );

      it("runs the wake once after a restart, as the person who asked", async () => {
        await openSession("web");
        const person = await pairedPerson("ada");
        await electAs(person.authority);
        const saved = await record();
        expect(saved!.stateJson).toContain(person.profileId);
        expect(saved!.stateJson).not.toContain(person.device.tokens!.operator!.token);
        killGateway();
        await makeDue();
        expect(await startGateway()).toMatchObject({ dispatched: 1, failed: 0 });
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain("finish the report");
        expect(authorities[0]).toMatchObject({ profileId: person.profileId });
        expect(authorities[0]).not.toBe(person.authority);
        expect(await record()).toMatchObject({ status: "succeeded" });
        killGateway();
        await startGateway();
        expect(prompts).toHaveLength(1);
        expect(await owedNotices()).toEqual([]);
        expect(refusedOpens).toEqual([]);
      });

      it("runs a wake a recovered wake asked for, after another restart", async () => {
        await openSession("web");
        const person = await pairedPerson("ada");
        await electAs(person.authority);
        killGateway();
        await makeDue();
        electInTurn = "send the report";
        await startGateway();
        // The recovered turn is a turn like any other: its own election holds the same bounds.
        await turnEnded("send the report");
        killGateway();
        await makeDue("send the report");
        expect(await startGateway()).toMatchObject({ dispatched: 1, failed: 0 });
        expect(prompts).toHaveLength(2);
        expect(prompts[1]).toContain("send the report");
        expect(authorities[1]).toMatchObject({
          profileId: person.profileId,
          scopes: authorities[0]!.scopes,
        });
        expect(refusedOpens).toEqual([]);
      });

      it("keeps a wake that comes due while its Gateway stops in this process", async () => {
        await openSession("web");
        await electAs((await pairedPerson("ada")).authority);
        await makeDue();
        const stopped = gateway!.resolveGatewayContext!;
        getGatewayContextLifetime(getCanonicalGatewayContextResolver(stopped)!).abort();
        gateway = undefined;
        await withPluginRuntimeGatewayContextResolver(stopped, () =>
          dispatchPendingContinuationWork({ sessionKey }),
        );
        expect(await record()).toMatchObject({ status: "queued" });
        expect(await owedNotices()).toEqual([]);
        // The next Gateway starts in the same process, where the dead custody is still in memory.
        await rewriteRecord(({ recoveryDueAt: _retry, ...state }) => state);
        expect(await startGateway()).toMatchObject({ dispatched: 1, failed: 0 });
        expect(prompts).toHaveLength(1);
        expect(refusedOpens).toEqual([]);
      });

      it("refuses the wake when the person's device was removed before the restart", async () => {
        await openSession("web");
        const person = await pairedPerson("ada");
        await electAs(person.authority);
        killGateway();
        await makeDue();
        await removePairedDevice(person.device.deviceId, pair.root);
        expect(await startGateway()).toMatchObject({ dispatched: 0, failed: 1 });
        await expectRefused(
          `Retained operator authority revoked: ${operatorRefusalText("sign-in-ended")}`,
        );
      });

      it("refuses the wake when the person's scopes narrowed before the restart", async () => {
        await openSession("web");
        const person = await pairedPerson("ada");
        await electAs(person.authority);
        killGateway();
        await makeDue();
        const narrowed = pairedOperator();
        narrowed.approvedScopes = ["operator.sessions.write"];
        narrowed.tokens!.operator!.scopes = ["operator.sessions.write"];
        databaseAdmission.withEngineStoreAdmission(() =>
          persistDevices(pair.root, [narrowed], "both"),
        );
        expect(await startGateway()).toMatchObject({ dispatched: 0, failed: 1 });
        await expectRefused(
          "Retained operator authority revoked: its operator scopes narrowed below the grant",
        );
      });

      it.for([
        {
          grant: "another person",
          change: { requester: { profileId: "someone-else" } },
          refused: "the saved grant belongs to another requester",
        },
        {
          grant: "another session",
          change: { ownerSessionKey: "agent:main:elsewhere" },
          refused: "the saved grant belongs to another session",
        },
        {
          grant: "another wake",
          change: { recordId: "another-wake" },
          refused: "the saved grant belongs to another wake",
        },
        {
          grant: "nobody readable",
          change: { source: 1 },
          refused:
            "the saved grant is unreadable | Queued operator recovery source is invalid; submit a new request.",
        },
      ])("refuses a wake whose saved grant names $grant", async ({ change, refused }) => {
        await openSession("web");
        await electAs((await pairedPerson("ada")).authority);
        await rewriteRecord((state) => ({
          ...state,
          operatorGrant: { ...(state.operatorGrant as object), ...change },
        }));
        killGateway();
        await makeDue();
        expect(await startGateway()).toMatchObject({ dispatched: 0, failed: 1 });
        await expectRefused(`Retained operator authority revoked: ${refused}`);
      });

      it("keeps the wake while the new Gateway cannot check access yet", async () => {
        await openSession("web");
        await electAs((await pairedPerson("ada")).authority);
        killGateway();
        await makeDue();
        const readConfig = vi.fn(() => {
          throw new GatewayOperatorAccessUnavailableError();
        });
        expect(await startGateway(readConfig)).toMatchObject({ dispatched: 0, failed: 0 });
        expect(readConfig).toHaveBeenCalled();
        expect(await record()).toMatchObject({ status: "queued" });
        expect(await owedNotices()).toEqual([]);
        expect(prompts).toEqual([]);
        killGateway();
        await rewriteRecord(({ recoveryDueAt: _retry, ...state }) => state);
        expect(await startGateway()).toMatchObject({ dispatched: 1, failed: 0 });
        expect(prompts).toHaveLength(1);
        expect(refusedOpens).toEqual([]);
      });

      it.for([
        ["still the owner", "the tool"],
        ["no longer the owner", "the tool"],
        ["still the owner", "a bracket"],
        ["no longer the owner", "a bracket"],
      ] as const)(
        "decides a Discord command owner's wake afresh after a restart: %s, asked with %s",
        async ([after, how]) => {
          const owned = { ...config, commands: { ownerAllowFrom: ["discord:900"] } };
          setRuntimeConfigSnapshot(owned);
          await openSession("channel");
          const host = createHostIngressFixture("discord", owned, {
            resolveGatewayContext: () => gateway,
          });
          const message = ingressMessage("discord", sessionKey, "900", {
            accountId: "team",
            message: { rawBody: "please finish the report later" },
          });
          const channelIngress = await host.ingress.resolveStable(
            ingressInput(message, { identity: { authentication: "verified" } }),
          );
          if (how === "the tool") {
            electInTurn = "finish the report";
          } else {
            answer = "More to do.\nCONTINUE_WORK:300";
          }
          await getReplyFromConfig(host.buildContext({ ...message, channelIngress }), {}, owned);
          answer = "";
          expect(prompts).toHaveLength(1);
          expect(authorities[0]?.channelOwner).toMatchObject({ senderId: "900" });
          // The turn's end, not its tool call, starts the wake's clock.
          await turnEnded();
          killGateway();
          const next = after === "still the owner" ? owned : config;
          setRuntimeConfigSnapshot(next);
          await makeDue();
          const work = await startGateway(() => next);
          if (after === "still the owner") {
            expect(work).toMatchObject({ dispatched: 1, failed: 0 });
            expect(prompts).toHaveLength(2);
            if (how === "the tool") {
              expect(prompts[1]).toContain("finish the report");
            }
            expect(authorities[1]?.channelOwner).toMatchObject({ senderId: "900" });
            expect(await record()).toMatchObject({ status: "succeeded" });
            expect(await owedNotices()).toEqual([]);
          } else {
            expect(work).toMatchObject({ dispatched: 0, failed: 1 });
            await expectRefused(
              `Retained operator authority revoked: ${operatorRefusalText("owner-removed", "run your saved work")}`,
              { prompts: 1 },
            );
          }
        },
      );

      it.for(["web", "channel"] as const)(
        "tells a %s session once that a wake with no saved record did not run",
        async (where) => {
          await openSession(where);
          // What an older build left: the wake is marked as a person's, and nothing says whose.
          await elect({ elector: { kind: "person" } });
          killGateway();
          await makeDue();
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
          expect(prompts.join("\n")).not.toContain("finish the report");
          expect(prompts.join("\n")).not.toContain(CONTINUATION_WORK_RETRY_EXHAUSTED_NOTICE);
          expect(await owedNotices()).toEqual([]);
          expect(refusedOpens).toEqual([]);
        },
      );
    });
  }
});
