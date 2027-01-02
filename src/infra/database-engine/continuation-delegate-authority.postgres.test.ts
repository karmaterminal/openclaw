// What a delegate was accepted under, over a Gateway restart: on a person's authority it is refused,
// under the agent's own policy it starts once, and a record that cannot say is held. Databases,
// workers, main-thread guard, custody boot, reply admission and the notice queue are real; the model
// and the child are scripted. The SQLite pair runs the same scenarios.
import "../../test-utils/prepare-compiled-subprocesses.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { QueueMode } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/users.js";
import { readRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import {
  admitModelTurn,
  completionConfig,
} from "../../agents/bash-tools.lifecycle.test-support.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { isSharedGatewayOwnerRunAuthority } from "../../agents/harness/host-private-capabilities.js";
import {
  createOperationalRunInstanceRef,
  type OperationalRunInstanceRef,
} from "../../agents/operational-run-instance.js";
import { coordinateSubagentContinuation } from "../../agents/subagent-announce.continuation.runtime.js";
import { subagentRuns } from "../../agents/subagents/registry/subagent-registry-memory.js";
import { mutateSubagentRuns } from "../../agents/subagents/registry/subagent-registry-persistence.js";
import { markSubagentRunPausedAfterYield } from "../../agents/subagents/registry/subagent-registry-run-pause.js";
import {
  adoptPausedSubagentRunForFollowUp,
  adoptRestartRetainedSubagentRun,
  registerSubagentRun,
  replaceSubagentRunAfterSteerCore,
  resetSubagentRegistryForTests,
} from "../../agents/subagents/registry/subagent-registry.test-helpers.js";
import type { SubagentRunRecord } from "../../agents/subagents/registry/subagent-registry.types.js";
import { createContinueDelegateTool } from "../../agents/tools/continue-delegate-tool.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import {
  listHeldBracketElections,
  reconcileBracketElection,
} from "../../auto-reply/continuation/bracket-election-quarantine.js";
import { readContinuationSession } from "../../auto-reply/continuation/continuation-session.js";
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
import { CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG } from "../../auto-reply/continuation/custody/spawn-interrupted-notice.js";
import { readDelegateDispatchBasis } from "../../auto-reply/continuation/delegate-dispatch-grant.js";
import { clearDelegateDispatchHedge } from "../../auto-reply/continuation/delegate-dispatch-hedge.js";
import { recoverPendingContinuationDelegates } from "../../auto-reply/continuation/delegate-dispatch-recovery.js";
import { resetDelegateDispatchHedgesForTests } from "../../auto-reply/continuation/delegate-dispatch.js";
import { getContinuationDelegateQueueDepths } from "../../auto-reply/continuation/delegate-flow-store.js";
import { resolveCompletionRequesterContinuationChainId } from "../../auto-reply/continuation/delegate-fold-payment.js";
import {
  isLiveDelegateAuthorityHeld,
  resetLiveDelegateAuthoritiesForTests,
} from "../../auto-reply/continuation/delegate-live-authority.js";
import {
  claimStagedPostCompactionDelegates,
  releaseStagedPostCompactionDelegateToQueue,
  toSessionPostCompactionDelegate,
} from "../../auto-reply/continuation/delegate-store-post-compaction.js";
import {
  annotateQueuedDelegatesChainTokensFold,
  cancelPendingDelegates,
  consumePendingDelegates,
  enqueuePendingDelegate,
} from "../../auto-reply/continuation/delegate-store.js";
import { resetContinueDelegateTurnAdmissionForTests } from "../../auto-reply/continuation/delegate-turn-admission.js";
import {
  describeHeldRecordFiles,
  UNMARKED_DELEGATE_HELD_TAG,
} from "../../auto-reply/continuation/delegate-unmarked-hold.js";
import { POST_COMPACTION_DELEGATE_TTL_MS } from "../../auto-reply/continuation/post-compaction-staleness.js";
import { rearmKeptContinuations } from "../../auto-reply/continuation/session-reset.js";
import { getReplyFromConfig } from "../../auto-reply/reply/get-reply.js";
import type { MsgContext, RuntimeMsgContext } from "../../auto-reply/templating.js";
import { createChannelAdmissionAudit } from "../../channels/message-access/admission-evidence.js";
import {
  createHostIngressFixture,
  ingressInput,
  ingressMessage,
} from "../../channels/message-access/host-ingress.test-support.js";
import { captureRuntimeConfigAsyncReader } from "../../config/io.runtime.js";
import {
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { publishSystemEventStoreConfig } from "../../config/sessions/session-store-path.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { bindScheduledExecutionContext } from "../../cron/execution-context-registry.js";
import type { ScheduledExecutionContext } from "../../cron/scheduled-occurrence.js";
import { captureAgentTurnPrincipal } from "../../gateway/agent-turn/principal.js";
import { captureGatewayAuthPolicy } from "../../gateway/auth-policy.js";
import { readOperatorToolRunAuthority } from "../../gateway/operator-invocation-authority.js";
import { prepareGatewayOperatorRunAuthority } from "../../gateway/operator-run-authority.js";
import {
  pairedOperator,
  persistDevices,
} from "../../gateway/operator-run-recovery.test-support.js";
import { runWithOperatorToolGatewayAuthority } from "../../gateway/operator-tool-gateway-authority.js";
import { createChatSendMessageInjectionStarter } from "../../gateway/server-methods/chat-send-message-injection.js";
import type { GatewayClient, GatewayRequestContext } from "../../gateway/server-methods/types.js";
import {
  createContext,
  createOperatorClient,
} from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { createSyntheticPluginRuntimeClient } from "../../gateway/server-plugin-runtime-client.js";
import { deliverQueuedSessionDelivery } from "../../gateway/server-restart-sentinel.js";
import { prepareBundledDiscoveryMode } from "../../plugins/bundled-discovery-state.js";
import { setGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-snapshot.js";
import { createEmptyPluginMetadataSnapshot } from "../../plugins/plugin-metadata-empty.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  bindGatewayContextResolver,
  clearGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { trackPersonTurn } from "../../sessions/person-turn.js";
import type {
  ReplyMessageInjectionOptions,
  ReplyOperation,
} from "../../sessions/session-controller.contracts.js";
import { retireSessionControllerInput } from "../../sessions/session-controller.mailbox-source.js";
import { reserveSessionControllerSource } from "../../sessions/session-controller.mailbox.js";
import {
  beginReplyMessageInjectionTarget,
  captureReplyMessageInjectionTarget,
} from "../../sessions/session-controller.message-injection.js";
import * as messageJoin from "../../sessions/session-controller.message-join.js";
import { getSessionControllerOperation } from "../../sessions/session-controller.state.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { prepareSessionParticipantInput } from "../../sessions/session-participant-input.js";
import { getActiveContinuationTurnContext } from "../../state/continuation-turn-context-store.js";
import {
  promoteActiveContinuationTurn,
  runWithAdoptedContinuationTurnContext,
  settleActiveContinuationTurn,
} from "../../state/continuation-turn-context.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../../state/user-profiles.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { emitAgentEvent } from "../agent-events.js";
import { resolveAuthenticatedDeviceTokenIdentity } from "../device-pairing-identity.js";
import { loadPairedDevicePairingStoreRecordReadOnly } from "../device-pairing-store-readonly.js";
import { removePairedDevice } from "../device-pairing.js";
import { recoverPendingSessionDeliveries } from "../session-delivery-queue-recovery.js";
import {
  ackSessionDelivery,
  loadPendingSessionDeliveries,
} from "../session-delivery-queue-storage.js";
import { peekSystemEvents, resetSystemEventsForTest } from "../system-events.js";
import { installDatabaseProcessRole, withEngineStoreAdmission } from "./admission-scope.js";
import {
  mixedAgentConnection,
  continuationPairs,
  useMixedAgentPair,
} from "./mixed-agent.conformance.test-support.js";

const world = vi.hoisted(() => ({
  starts: [] as string[],
  /** Saves the started child's run, where the real spawn does. */
  /** The operator scopes each of those starts found around it. */
  rights: [] as Array<readonly string[] | undefined>,
  register: undefined as ((childSessionKey: string, runId: string) => Promise<void>) | undefined,
  /** Whether a run that ends reports to its requester, which also drains its delegates. */
  reports: true,
  /** What the model does in a turn the Gateway starts to hand a session its helper's result. */
  agentTurn: undefined as ((sessionKey: string, runId: string) => Promise<void>) | undefined,
}));

// mock-isolation: The turn that gets a helper's result is scripted; what starts it stays real.
vi.mock("../../gateway/agent-turn/agent-turn-service.js", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../gateway/agent-turn/agent-turn-service.js")>();
  return {
    ...real,
    createAgentTurnService: ((...args) => {
      const model = world.agentTurn;
      return model
        ? {
            ...real.createAgentTurnService(...args),
            startTurn: async ({ preflight, controllerInput, io }) => {
              const { sessionKey, idempotencyKey: runId } = preflight.request;
              await controllerInput?.onTranscriptCommitted?.(runId);
              await model(sessionKey!, runId);
              io.emitAcceptance([
                true,
                {
                  runId,
                  status: "ok",
                  inputProcessingCompleted: true,
                  result: { payloads: [{ text: "The notes are ready." }] },
                },
                undefined,
              ]);
            },
          }
        : real.createAgentTurnService(...args);
    }) satisfies typeof real.createAgentTurnService,
  };
});

// mock-isolation: No child runs; the test counts what was asked for.
vi.mock("../../agents/subagents/spawn/subagent-spawn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/subagents/spawn/subagent-spawn.js")>()),
  spawnSubagentDirect: async (params: { task: string; continuationChildRunId?: string }) => {
    world.starts.push(params.task.replace(/^.*: /u, ""));
    world.rights.push(readOperatorToolRunAuthority()?.scopes);
    const runId = params.continuationChildRunId!;
    const childSessionKey = `agent:main:subagent:${runId}`;
    await world.register?.(childSessionKey, runId);
    return { status: "accepted", childSessionKey, runId };
  },
}));
// mock-isolation: Synthetic model decisions; admission, queue, custody and the notice stay real.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const runEmbeddedAgentMock = vi.mocked(runEmbeddedAgent);

// mock-isolation: A test that brings a due time forward can keep the ended turn's report out.
vi.mock(
  "../../agents/subagents/registry/subagent-registry-announce-flow.js",
  async (importOriginal) => {
    const real =
      await importOriginal<
        typeof import("../../agents/subagents/registry/subagent-registry-announce-flow.js")
      >();
    return {
      runRegistrySubagentAnnounceFlow: (async (params) =>
        world.reports
          ? await real.runRegistrySubagentAnnounceFlow(params)
          : "delivered") satisfies typeof real.runRegistrySubagentAnnounceFlow,
    };
  },
);

// mock-isolation: The real hedge asks again, on a test-sized interval.
vi.mock("../../auto-reply/continuation/delegate-dispatch-hedge.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../auto-reply/continuation/delegate-dispatch-hedge.js")
  >()),
  DELEGATE_DISPATCH_RETRY_MS: 200,
}));

installDatabaseProcessRole("gateway");

await Promise.all([
  import("../../auto-reply/dispatch.js"),
  import("../../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

const TASK = "publish the notes";
const ORDINARY = "water the plants";
const MAX_CHAIN = 3;
/** Long enough to outlive the process; a test brings the due time forward. */
const LATER = 300;
let sequence = 0;

describe.skipIf(!mixedAgentConnection)("what a saved delegate was accepted under", () => {
  for (const { stateEngine, agentEngine } of continuationPairs) {
    describe(`${stateEngine} state, ${agentEngine} agent`, () => {
      const pair = useMixedAgentPair(stateEngine, agentEngine);
      const prompts: string[] = [];
      const authorities: Array<AdmittedRunOperatorAuthority | undefined> = [];
      /** The next turn calls continue_delegate with these. */
      let electInTurn: Record<string, unknown> | undefined;
      /** What reaches the session while that turn is at work, before it delegates. */
      let duringTurn: ((params: RunEmbeddedAgentParams) => unknown) | undefined;
      /** The next turn that is given this text calls the tool, or answers with this bracket. */
      let electWhenAsked:
        | { about: string; args?: Record<string, unknown>; bracket?: string }
        | undefined;
      let config: OpenClawConfig;
      let gateway: GatewayRequestContext | undefined;
      let sessionKey = "";
      const usedSessions = new Set<string>();

      beforeAll(() => {
        const configPath = process.env.OPENCLAW_CONFIG_PATH!;
        const base = completionConfig(path.join(pair.root, "workspace"));
        fs.writeFileSync(
          configPath,
          JSON.stringify({
            ...JSON.parse(fs.readFileSync(configPath, "utf8")),
            ...base,
            tools: { ...base.tools, sessions_spawn: { attachments: { enabled: true } } },
            agents: {
              ...base.agents,
              defaults: {
                ...base.agents?.defaults,
                continuation: { enabled: true, minDelayMs: 0, maxChainLength: MAX_CHAIN },
              },
            },
          }),
        );
        resetConfigRuntimeState();
      });
      beforeEach(async () => {
        vi.stubEnv("OPENCLAW_TEST_FAST", "0");
        // Stored runs are read as a Gateway reads them; tests skip that by default.
        vi.stubEnv("OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE", "1");
        setActivePluginRegistry(createEmptyPluginRegistry());
        const base = await captureRuntimeConfigAsyncReader()();
        config = { ...base, commands: { ownerAllowFrom: ["discord:900"] } };
        (await prepareBundledDiscoveryMode())();
        setGatewayPluginMetadataSnapshot(createEmptyPluginMetadataSnapshot(), { config });
        publishSystemEventStoreConfig(config);
        setRuntimeConfigSnapshot(config);
        runEmbeddedAgentMock.mockImplementation(async (params: RunEmbeddedAgentParams) => {
          prompts.push(`${params.currentInboundContext?.text ?? ""}\n${params.prompt}`);
          await admitModelTurn(params);
          const authority =
            readRunOperatorAuthority(params) ??
            getPluginRuntimeGatewayRequestScope()?.client?.internal?.operatorRunAuthority;
          authorities.push(authority);
          const asked = prompts.at(-1)!.includes(electWhenAsked?.about ?? "\0")
            ? electWhenAsked
            : undefined;
          electInTurn ??= asked?.args;
          if (electInTurn) {
            const args = electInTurn;
            electInTurn = undefined;
            const meanwhile = duringTurn;
            duringTurn = undefined;
            await meanwhile?.(params);
            await elect(args, authority, params.runId, { requesterOrigin: params.requesterOrigin });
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
                payloads: asked?.bracket ? [{ text: asked.bracket }] : [],
                meta: {
                  durationMs: 1,
                  terminalReply: asked?.bracket
                    ? { disposition: "visible" as const, text: asked.bracket }
                    : { disposition: "silent" as const },
                },
              };
            },
          );
        });
        sessionKey = await freshSession();
        await startGateway();
      });
      async function freshSession() {
        const key = `agent:main:delegate-authority-${++sequence}`;
        usedSessions.add(key);
        await replaceSessionEntry(
          { agentId: "main", sessionKey: key },
          {
            sessionId: `delegate-authority-${sequence}`,
            lifecycleRevision: "original",
            updatedAt: Date.now(),
            delivery: normalizeSessionDeliveryState({
              context: { channel: "discord", to: "channel:100", accountId: "team" },
            }),
          },
        );
        return key;
      }
      afterEach(async () => {
        await endLeftovers();
        killGateway();
        world.register = undefined;
        await resetSubagentRegistryForTests({ persist: false });
        resetPluginRuntimeStateForTest();
        runEmbeddedAgentMock.mockReset();
        vi.restoreAllMocks();
        prompts.length = 0;
        authorities.length = 0;
        world.starts.length = 0;
        electInTurn = undefined;
        duringTurn = undefined;
        electWhenAsked = undefined;
        world.reports = true;
        world.agentTurn = undefined;
      });

      /** What a test leaves waiting would come due, or be told, in a later one on this database. */
      async function endLeftovers() {
        const queue = captureOpenClawStateWorkerContext();
        const entries = await loadPendingSessionDeliveries(queue);
        await Promise.all(entries.map((entry) => ackSessionDelivery(entry.id, queue)));
        await Promise.all([...usedSessions].map((key) => cancelPendingDelegates(key)));
        usedSessions.clear();
      }
      /** The process ends: every timer, claim and authority in memory is gone. */
      function killGateway() {
        resetDelegateDispatchHedgesForTests();
        resetContinueDelegateTurnAdmissionForTests();
        resetLiveDelegateAuthoritiesForTests();
        resetContinuationWakesForTest();
        resetSystemEventsForTest();
        resetGatewayWorkAdmission();
        resetContinuationCustodyProjection();
        clearGatewayContextResolver(subagentRuns);
        gateway = undefined;
      }
      async function startGateway() {
        const instance = createContext(
          [["agent", "operator.write", "test", () => expect.unreachable()]],
          () => config,
        );
        instance.localEmbedded = true;
        instance.resolveGatewayContext = () => (gateway === instance ? instance : undefined);
        gateway = instance;
        // As a Gateway's start does when it activates the sub-agent registry.
        bindGatewayContextResolver(subagentRuns, () => gateway);
        await runContinuationCustodyBoot({
          armedAt: Date.now(),
          resolveGatewayContext: () => gateway,
          whenSubagentRegistryActivated: async () => {},
        });
        await drainQueue();
      }
      async function drainQueue() {
        await recoverPendingSessionDeliveries({
          deliver: (entry) =>
            deliverQueuedSessionDelivery({
              deps: {} as never,
              entry,
              resolveGatewayContext: () => gateway,
            }),
          queueContext: captureOpenClawStateWorkerContext(),
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        });
        await settleContinuationWakesForTest();
      }
      async function restartTwice() {
        for (let start = 0; start < 2; start += 1) {
          killGateway();
          await startGateway();
        }
      }

      /** The real tool, in a turn of `operatorAuthority`'s, or of nobody's. */
      const elect = (
        args: Record<string, unknown>,
        operatorAuthority?: AdmittedRunOperatorAuthority,
        runId?: string,
        caller?: {
          operationalRunInstance?: OperationalRunInstanceRef;
          requesterOrigin?: RunEmbeddedAgentParams["requesterOrigin"];
        },
      ) =>
        withGatewayToolCallerIdentity(
          {
            ...caller,
            agentId: "main",
            sessionKey,
            operatorAuthority,
            gatewayContextResolver: () => gateway,
          },
          () =>
            createContinueDelegateTool({
              agentSessionKey: sessionKey,
              ...(runId ? { runId } : {}),
            }).execute(`call-${String(args.task)}`, args),
        );
      /** A Discord message through the channel's real ingress; without a sender nobody is admitted. */
      async function fromIngress(
        senderId: string | undefined,
        about = "publish the notes",
        authentication: "verified" | "asserted" = "verified",
      ) {
        const host = createHostIngressFixture("discord", config, {
          channelAdmissionAudit: gateway?.channelAdmissionAudit,
          resolveGatewayContext: () => gateway,
        });
        const message = ingressMessage("discord", sessionKey, senderId ?? "", {
          accountId: "team",
          messageId: randomUUID(),
          message: { rawBody: `please ${about} later` },
        });
        if (senderId === undefined) {
          return host.buildContext(message);
        }
        const channelIngress = await host.ingress.resolveStable(
          ingressInput(message, { identity: { authentication } }),
        );
        return host.buildContext({ ...message, channelIngress });
      }
      /** A turn of the Discord command owner in which the model delegates. */
      async function ownerTurn(args: Record<string, unknown>) {
        electInTurn = args;
        await getReplyFromConfig(await fromIngress("900"), {}, config);
        expect(authorities.at(-1)?.channelOwner).toMatchObject({ senderId: "900" });
        expect(await record(String(args.task))).toBeDefined();
      }
      /** Anyone's next message; its turn reads whatever waits for the session. */
      const say = (text: string) =>
        getReplyFromConfig(
          {
            Body: text,
            BodyForAgent: text,
            BodyForCommands: text,
            Provider: "discord",
            Surface: "discord",
            OriginatingChannel: "discord",
            OriginatingTo: "channel:100",
            From: "channel:100",
            To: "channel:100",
            AccountId: "team",
            SessionKey: sessionKey,
            AgentId: "main",
          },
          {},
          config,
        );

      const record = async (task: string) =>
        (await listContinuationRecords({ ownerSessionKey: sessionKey })).find((saved) =>
          saved.stateJson.includes(JSON.stringify(task)),
        );
      async function rewrite(
        task: string,
        change: (state: Record<string, unknown>) => Record<string, unknown>,
        dueAt?: number,
      ) {
        const saved = (await record(task))!;
        await expect(
          updateContinuationRecords(
            [
              {
                recordId: saved.recordId,
                ownerSessionKey: sessionKey,
                expectedRevision: saved.revision,
                patch: {
                  stateJson: JSON.stringify(
                    change(JSON.parse(saved.stateJson) as Record<string, unknown>),
                  ),
                  ...(dueAt === undefined ? {} : { dueAt }),
                },
              },
            ],
            { now: Date.now() },
          ),
        ).resolves.toMatchObject({ outcome: "applied" });
      }
      const makeDue = (task: string) =>
        rewrite(task, (state) => ({ ...state, delayMs: 0 }), Date.now());
      /** What a build before the distinction left. */
      const unmark = (task: string) =>
        rewrite(task, ({ dispatchGrant: _basis, ...state }) => state);
      const notices = async (tag: string) =>
        (await loadPendingSessionDeliveries(captureOpenClawStateWorkerContext())).filter(
          (entry) =>
            entry.sessionKey === sessionKey &&
            entry.kind === "systemEvent" &&
            entry.text.includes(tag),
        );
      const shown = (tag: string) => prompts.map((prompt) => prompt.split(tag).length - 1);
      /** One saved notice, read by exactly one turn, and none after that. */
      async function expectToldOnce(tag: string) {
        expect(await notices(tag)).toHaveLength(1);
        if (tag === CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG) {
          await expectRefusalToldOnce();
          expect(await notices(tag)).toEqual([]);
          return;
        }
        const before = prompts.length;
        await say("are you there?");
        await say("and now?");
        expect(shown(tag).slice(before)).toEqual([1, 0]);
        expect(await notices(tag)).toEqual([]);
      }
      /**
       * The session's next turn, and no later one, is told that the delegate won't start and that
       * nobody does its work instead. What the work was is not said, nor to send it again.
       */
      async function expectRefusalToldOnce() {
        const before = prompts.length;
        await say("are you there?");
        await say("and now?");
        expect(shown(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG).slice(before)).toEqual([1, 0]);
        const told = prompts[before];
        expect(told).toMatch(
          /Delegate \S+, requested at \d{4}-\d\d-\d\dT\S+Z, did not start and will not start: the access it was requested under could not be confirmed when it was due\./u,
        );
        expect(told).toContain(
          "Do not redo that work on your own; ask for it to be requested again if it is still needed.",
        );
        expect(prompts.slice(before).join("\n")).not.toContain(TASK);
        expect(prompts.slice(before).join("\n")).not.toMatch(
          /send your message again|spawn failed|grant|revoked|expired|Task:/u,
        );
      }
      const entry = () =>
        withEngineStoreAdmission(() => loadSessionEntry({ agentId: "main", sessionKey }));
      /** The same process looks at its due delegates, as its timer does. */
      const dispatchDue = () =>
        recoverPendingContinuationDelegates({ ctx: { resolveGatewayContext: () => gateway } });
      /** Long enough for the hedge to have asked again, more than once. */
      const askedAgain = () => sleep(700);
      /** Between two questions the delegate is back in the queue, without a refusal. */
      const expectWaiting = () =>
        vi.waitFor(
          async () => {
            const waiting = (await record(TASK))!;
            expect(waiting.status).toBe("queued");
            expect(waiting.failureReason).toBeUndefined();
            expect(world.starts).toEqual([]);
          },
          { timeout: 5_000 },
        );

      it("refuses a command owner's delegate after a restart, and says so once", async () => {
        await ownerTurn({ task: TASK, delaySeconds: LATER });
        killGateway();
        await makeDue(TASK);
        await restartTwice();
        expect(world.starts).toEqual([]);
        expect(await record(TASK)).toMatchObject({
          status: "failed",
          failureReason: "owner-authority-unavailable",
        });
        const [notice] = await notices(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG);
        expect(notice?.kind === "systemEvent" && notice.text).not.toMatch(
          /900|discord:|owner|scope/iu,
        );
        // The notice never runs a turn of its own.
        expect(prompts).toHaveLength(1);
        await expectToldOnce(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG);
        await restartTwice();
        expect(world.starts).toEqual([]);
        expect(await notices(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG)).toEqual([]);
      });

      it("starts an ordinary delegate once after a restart", async () => {
        await elect({ task: ORDINARY, delaySeconds: LATER });
        killGateway();
        await makeDue(ORDINARY);
        await restartTwice();
        expect(world.starts).toEqual([ORDINARY]);
        expect(await record(ORDINARY)).toMatchObject({ status: "succeeded" });
      });

      /** The Gateway's owner, signed in; `change` is why no authority comes back for them. */
      const signedIn = (change: Partial<GatewayClient>): GatewayClient => {
        const client = createOperatorClient({
          profileId: GATEWAY_OWNER_PROFILE_ID,
          scopes: ["operator.admin"],
        });
        return { ...client, internal: { authenticatedOperator: true }, ...change };
      };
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
      const electOn = (client: GatewayClient, args: Record<string, unknown>) =>
        inScopeOf(client, () => elect(args));
      const systemClient = () =>
        createSyntheticPluginRuntimeClient({ operatorRoleActor: { kind: "system" } });

      it.for([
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
      ] satisfies Array<[string, Partial<GatewayClient>]>)(
        "never takes a delegate for ordinary from a person %s",
        async ([, change]) => {
          await electOn(signedIn(change), { task: TASK, delaySeconds: LATER });
          await electOn(systemClient(), { task: ORDINARY, delaySeconds: LATER });
          await makeDue(TASK);
          await makeDue(ORDINARY);
          await dispatchDue();
          await restartTwice();
          expect(world.starts).toEqual([ORDINARY]);
          expect(await record(TASK)).toMatchObject({
            status: "failed",
            failureReason: "owner-authority-unavailable",
          });
          await expectToldOnce(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG);
        },
      );

      it("never takes a delegate for ordinary from a tool source without its authority", async () => {
        await runWithOperatorToolGatewayAuthority(
          {
            authenticatedUserProfile: signedIn({}).authenticatedUserProfile,
            scopes: ["operator.admin"],
            signal: new AbortController().signal,
          },
          () => electOn(systemClient(), { task: TASK, delaySeconds: LATER }),
        );
        await makeDue(TASK);
        await restartTwice();
        expect(world.starts).toEqual([]);
        await expectToldOnce(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG);
      });

      /** A person signed in to this Gateway with a paired device; it can check them again later. */
      const people = new Map<number, ReturnType<typeof signInPerson>>();
      /** One per session. Saved on this thread, so call it before anything else is at work. */
      function pairedPerson() {
        const person = people.get(sequence) ?? signInPerson();
        people.set(sequence, person);
        return person;
      }
      async function signInPerson() {
        const device = pairedOperator();
        const profile = withEngineStoreAdmission(() => {
          persistDevices(pair.root, [device], "both");
          return ensureProfileForEmail(`person-${sequence}@example.test`);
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
        return { device, authority: captured!.authority };
      }
      /** Somebody else at a chat window of this Gateway, or whoever holds its shared token. */
      async function signInOther(shared: boolean) {
        const { id: profileId } = withEngineStoreAdmission(() =>
          shared
            ? ensureGatewayOwnerProfile("Gateway owner")
            : ensureProfileForEmail(`other-${sequence}@example.test`),
        );
        const client = createOperatorClient({ profileId, scopes: ["operator.admin"] });
        client.connect.client.id = "openclaw-control-ui";
        client.connect.client.mode = "webchat";
        client.internal = { authenticatedOperator: true };
        client.authPolicy = captureGatewayAuthPolicy(config, {
          role: "operator",
          authMethod: "token",
        });
        client.usesSharedGatewayAuth = shared;
        client.sharedGatewaySessionGeneration = shared ? "fixture-generation" : undefined;
        const captured = await prepareGatewayOperatorRunAuthority({
          client: captureAgentTurnPrincipal(client)!,
          context: gateway!,
          sourceAuthority: null,
        });
        expect(isSharedGatewayOwnerRunAuthority(captured!.authority)).toBe(shared);
        return captured!.authority;
      }
      async function electAsPerson(delaySeconds = LATER) {
        const person = await pairedPerson();
        await elect({ task: TASK, delaySeconds }, person.authority);
        expect((await record(TASK))!.stateJson).toContain('"kind":"gateway"');
        return person;
      }

      it("waits for a Gateway that is not there and starts the delegate once it answers", async () => {
        await electAsPerson();
        await makeDue(TASK);
        const instance = gateway;
        gateway = undefined;
        await dispatchDue();
        await askedAgain();
        await expectWaiting();
        gateway = instance;
        await vi.waitFor(() => expect(world.starts).toEqual([TASK]), { timeout: 10_000 });
        await askedAgain();
        await dispatchDue();
        expect(world.starts).toEqual([TASK]);
        expect(await record(TASK)).toMatchObject({ status: "succeeded" });
        await say("are you there?");
        expect(prompts.at(-1)).not.toMatch(/revoked|expired|\[continuation\]/u);
      });

      it("starts the delegate once when its Gateway is replaced while it is asked", async () => {
        await electAsPerson();
        await makeDue(TASK);
        const next = gateway!;
        let asked = 0;
        const leaving = createContext([], () => {
          asked += 1;
          gateway = next;
          return config;
        });
        leaving.resolveGatewayContext = () => (gateway === leaving ? leaving : undefined);
        gateway = leaving;
        await dispatchDue();
        expect(asked).toBeGreaterThan(0);
        expect(world.starts).toEqual([]);
        expect(await record(TASK)).toMatchObject({ status: "queued" });
        await vi.waitFor(() => expect(world.starts).toEqual([TASK]), { timeout: 10_000 });
        await askedAgain();
        expect(world.starts).toEqual([TASK]);
      });

      it("ends the wait at the grant's expiry, and says so once", async () => {
        await electAsPerson();
        await makeDue(TASK);
        const instance = gateway;
        gateway = undefined;
        await dispatchDue();
        await expectWaiting();
        clearDelegateDispatchHedge(sessionKey);
        await rewrite(TASK, (state) => ({
          ...state,
          dispatchGrant: { ...(state.dispatchGrant as object), expiresAt: Date.now() - 1 },
        }));
        await dispatchDue();
        await askedAgain();
        gateway = instance;
        await dispatchDue();
        expect(world.starts).toEqual([]);
        const ended = await record(TASK);
        expect(ended).toMatchObject({ status: "failed" });
        expect(ended!.failureReason).toMatch(/grant expired/u);
        await expectRefusalToldOnce();
      });

      it.for([
        ["in the same process", dispatchDue],
        ["after a restart", restartTwice],
      ] as const)(
        "refuses the delegate of a person whose device was removed, and says so once, %s",
        async ([, lookAgain]) => {
          const { device } = await electAsPerson();
          await removePairedDevice(device.deviceId);
          await makeDue(TASK);
          await lookAgain();
          await askedAgain();
          expect(world.starts).toEqual([]);
          const ended = await record(TASK);
          expect(ended).toMatchObject({ status: "failed" });
          expect(ended!.failureReason).toMatch(/grant was revoked/u);
          await expectRefusalToldOnce();
          await restartTwice();
          expect(world.starts).toEqual([]);
          expect(await notices("[continuation:")).toEqual([]);
        },
      );

      const BASES = ["owner-bound", "ordinary", "unmarked", "operator"] as const;
      /** A due delegate of this session, accepted under `basis`, with no authority left here. */
      async function dueDelegate(basis: (typeof BASES)[number]) {
        const args = { task: TASK, delaySeconds: LATER };
        if (basis === "owner-bound") {
          await ownerTurn(args);
        } else if (basis === "operator") {
          await electAsPerson();
        } else {
          await elect(args);
        }
        clearDelegateDispatchHedge(sessionKey);
        resetLiveDelegateAuthoritiesForTests();
        await makeDue(TASK);
        if (basis === "unmarked") {
          await unmark(TASK);
        }
      }
      async function expectDecidedBy(basis: (typeof BASES)[number]) {
        const starts = basis === "ordinary" || basis === "operator";
        await vi.waitFor(
          async () => expect((await record(TASK))?.status).toBe(starts ? "succeeded" : "failed"),
          { timeout: 10_000 },
        );
        await askedAgain();
        expect(world.starts).toEqual(starts ? [TASK] : []);
        expect((await record(TASK))!.endedAt === Number.MAX_SAFE_INTEGER).toBe(
          basis === "unmarked",
        );
        if (starts) {
          expect(await notices("[continuation:")).toEqual([]);
        } else {
          await expectToldOnce(
            basis === "unmarked"
              ? UNMARKED_DELEGATE_HELD_TAG
              : CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG,
          );
        }
      }

      it.for(BASES)("decides a delegate kept over a reset by its own record: %s", async (basis) => {
        await dueDelegate(basis);
        await withPluginRuntimeGatewayContextResolver(
          () => gateway,
          () =>
            rearmKeptContinuations({
              sessionKey,
              storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
            }),
        );
        await expectDecidedBy(basis);
      });

      /** This session was a sub-agent of `requester`; it is done, and its queue is looked at. */
      const complete = (
        task: string,
        requester = "agent:main:main",
        bound = true,
        findings = "done",
      ) =>
        coordinateSubagentContinuation({
          cfg: config,
          childSessionKey: sessionKey,
          childAgentId: "main",
          childRunId: `child-${sequence}`,
          targetRequesterSessionKey: requester,
          targetRequesterAgentId: "main",
          task,
          findings,
          skipAnnounceDelivery: true,
          loadEntry: (key) =>
            withEngineStoreAdmission(() => loadSessionEntry({ agentId: "main", sessionKey: key })),
          invalidateSessionEntry: () => {},
          ...(bound ? { resolveGatewayContext: () => gateway } : {}),
        });

      it.for(["prepare the notes", "[continuation:chain-hop:1] prepare the notes"])(
        "finds the process's Gateway for a finished run that is bound to none: %s",
        async (task) => {
          await dueDelegate("operator");
          bindGatewayContextResolver(subagentRuns, () => gateway);
          try {
            await complete(task, undefined, false);
            await expectDecidedBy("operator");
          } finally {
            clearGatewayContextResolver(subagentRuns);
          }
        },
      );

      it.for([
        ["a sub-agent's completion", "prepare the notes"],
        ["a chain hop", "[continuation:chain-hop:1] prepare the notes"],
      ] as const)("decides a delegate by its own record at %s", async ([, task]) => {
        for (const basis of BASES) {
          sessionKey = await freshSession();
          world.starts.length = 0;
          await dueDelegate(basis);
          await complete(task);
          await expectDecidedBy(basis);
        }
      });

      it("refuses a delegate still waiting after a sub-agent's completion, and says so once", async () => {
        await ownerTurn({ task: TASK, delaySeconds: 3 });
        resetLiveDelegateAuthoritiesForTests();
        await complete("prepare the notes");
        await expectDecidedBy("owner-bound");
      });

      it("keeps a chain hop's delegate until its Gateway answers", async () => {
        await dueDelegate("operator");
        const instance = gateway;
        gateway = undefined;
        await complete("[continuation:chain-hop:1] prepare the notes");
        await askedAgain();
        await expectWaiting();
        gateway = instance;
        await expectDecidedBy("operator");
      });

      it("tells the requester once why a chain hop's delegate was refused", async () => {
        const { device } = await electAsPerson();
        await removePairedDevice(device.deviceId);
        await makeDue(TASK);
        await complete("[continuation:chain-hop:1] prepare the notes", sessionKey);
        expect(world.starts).toEqual([]);
        expect(await record(TASK)).toMatchObject({ status: "failed" });
        await expectRefusalToldOnce();
      });

      it("says the same once when the chain hop ends with a delegate of its own", async () => {
        const { device } = await electAsPerson();
        await removePairedDevice(device.deviceId);
        await makeDue(TASK);
        await complete(
          "[continuation:chain-hop:1] prepare the notes",
          "agent:main:main",
          true,
          `done [[CONTINUE_DELEGATE: ${ORDINARY}]]`,
        );
        await askedAgain();
        expect(world.starts).not.toContain(TASK);
        const ended = await record(TASK);
        expect(ended).toMatchObject({ status: "failed" });
        expect(ended!.failureReason).toMatch(/grant was revoked/u);
        expect(peekSystemEvents("agent:main:main").join("\n")).not.toContain(TASK);
        await expectToldOnce(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG);
      });

      it("keeps a held delegate's files until the hold is ended", async () => {
        const root = path.join(pair.root, "attachments", "continuation-custody");
        const stored = (id: string) => fs.existsSync(path.join(root, id, "payload.json"));
        await elect({
          task: TASK,
          delaySeconds: LATER,
          attachments: [{ name: "notes.txt", content: "the notes" }],
        });
        const { attachmentId } = (await record(TASK))!;
        expect(stored(attachmentId!)).toBe(true);
        await unmark(TASK);
        await restartTwice();
        const held = (await record(TASK))!;
        expect(held).toMatchObject({ endedAt: Number.MAX_SAFE_INTEGER });
        expect(held.attachmentId).toBeUndefined();
        expect(stored(attachmentId!)).toBe(true);
        expect(await describeHeldRecordFiles(held)).toBe(" · 1 attached file kept");
        const [notice] = await notices(UNMARKED_DELEGATE_HELD_TAG);
        expect(notice?.kind === "systemEvent" && notice.text).toContain("attached file is kept");
        await expect(
          reconcileBracketElection({
            recordId: held.recordId,
            requester: { sessionKey, agentId: "main" },
          }),
        ).resolves.toBe("reconciled");
        expect(stored(attachmentId!)).toBe(false);
      });

      it("keeps a held delegate's file that could not be read when it was held", async () => {
        const root = path.join(pair.root, "attachments", "continuation-custody");
        await elect({
          task: TASK,
          delaySeconds: LATER,
          attachments: [{ name: "notes.txt", content: "the notes" }],
        });
        const file = path.join(root, (await record(TASK))!.attachmentId!, "payload.json");
        fs.chmodSync(file, 0o000);
        await unmark(TASK);
        await restartTwice();
        const held = (await record(TASK))!;
        expect(await describeHeldRecordFiles(held)).toBe(" · attached files missing or unreadable");
        expect(fs.existsSync(file)).toBe(true);
        fs.chmodSync(file, 0o600);
        expect(await describeHeldRecordFiles(held)).toBe(" · 1 attached file kept");
        const [notice] = await notices(UNMARKED_DELEGATE_HELD_TAG);
        expect(notice?.kind === "systemEvent" && notice.text).toContain("could not be read");
      });

      it("never takes a bracket's delegate for ordinary from a run that has lost its person", async () => {
        const saved = await enqueuePendingDelegate(
          sessionKey,
          { task: TASK },
          { electingOperatorProfileId: "someone" },
        );
        expect(readDelegateDispatchBasis(JSON.parse(saved.stateJson).dispatchGrant)).toBe(
          "owner-bound",
        );
        await dispatchDue();
        expect(world.starts).toEqual([]);
        await expectToldOnce(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG);
      });

      async function childSession(childSessionKey: string) {
        const row = {
          spawnedBy: "agent:main:main",
          sessionId: childSessionKey.split(":").at(-1)!,
          lifecycleRevision: "original",
          updatedAt: Date.now(),
        };
        await replaceSessionEntry({ agentId: "main", sessionKey: childSessionKey }, row);
        return row;
      }
      /** Saves the run of a sub-agent this scope starts, as the real launch does. */
      const launch = async (
        childSessionKey: string,
        runId: string,
        requester = sessionKey,
        requesterTurnRunId?: string,
        expectsCompletionMessage = false,
      ) => {
        // As the real spawn binds the answer to the session that asked (subagent-spawn-request.ts).
        const asking = expectsCompletionMessage
          ? await readContinuationSession({
              sessionKey: requester,
              storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
            })
          : undefined;
        await registerSubagentRun({
          runId,
          childSessionKey,
          childAgentId: "main",
          sessionEntry: await childSession(childSessionKey),
          requesterSessionKey: requester,
          requesterDisplayKey: requester,
          requesterTurnRunId,
          task: "prepare the notes",
          cleanup: "keep",
          expectsCompletionMessage,
          completionRequesterSessionId: asking?.sessionId,
          completionRequesterLifecycleRevision: asking?.lifecycleRevision,
          completionRequesterContinuationChainId:
            resolveCompletionRequesterContinuationChainId(asking),
          gatewayContextResolver: () => gateway,
        });
      };
      /** In a turn admitted for this person, as a tool call of it runs. */
      const inTurnOf = <T>(operatorAuthority: AdmittedRunOperatorAuthority, run: () => T) =>
        withGatewayToolCallerIdentity(
          { agentId: "main", sessionKey, operatorAuthority, gatewayContextResolver: () => gateway },
          run,
        );
      const childKey = (name: string) => {
        const key = `agent:main:subagent:${name}-${sequence}`;
        usedSessions.add(key);
        return key;
      };
      /** The sub-agent delegates with no client in its scope; then the delegate comes due. */
      async function childElects(childSessionKey: string, runId: string) {
        await childSession(childSessionKey);
        sessionKey = childSessionKey;
        world.starts.length = 0;
        await elect({ task: TASK, delaySeconds: LATER }, undefined, runId);
        clearDelegateDispatchHedge(sessionKey);
        await makeDue(TASK);
        await dispatchDue();
      }
      const expectRefusedOnce = async () => {
        expect(world.starts).toEqual([]);
        expect(await record(TASK)).toMatchObject({ failureReason: "owner-authority-unavailable" });
        expect(await notices(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG)).toHaveLength(1);
      };

      it("reads an ordinary sub-agent's run from the store when memory has lost it", async () => {
        const key = childKey("stored");
        await inScopeOf(systemClient(), () => launch(key, key));
        subagentRuns.clear();
        await childElects(key, key);
        expect(world.starts).toEqual([TASK]);
      });

      it("never takes a sub-agent's sub-agent for ordinary after its person was lost", async () => {
        const parent = childKey("lost-parent");
        const child = childKey("lost-child");
        await inScopeOf(signedIn({ invalidated: true }), () => launch(parent, parent));
        await inScopeOf(systemClient(), () => launch(child, child, parent));
        await childElects(child, child);
        await expectRefusedOnce();
      });

      /** Runs a delegate of this session to its start and leaves the turn in the child's session. */
      async function enterChildOf(whose: "owner" | "operator" | "nobody", after: string) {
        const started: string[] = [];
        world.register = async (key, runId) => {
          started.push(key, runId);
          await launch(key, runId);
        };
        const args = {
          task: ORDINARY,
          ...(after === "delay" ? { delaySeconds: LATER } : { mode: "post-compaction" }),
        };
        if (whose === "owner") {
          await ownerTurn(args);
        } else {
          await elect(args, whose === "operator" ? (await pairedPerson()).authority : undefined);
        }
        if (after === "delay") {
          await makeDue(ORDINARY);
          await dispatchDue();
        } else {
          await release();
          await drainQueue();
        }
        expect(world.starts).toEqual([ORDINARY]);
        world.register = undefined;
        world.starts.length = 0;
        sessionKey = started[0]!;
        return started[1]!;
      }
      it.for(["delay", "compaction"])(
        "starts the delegate of an ordinary delegate's child, started after a %s",
        async (after) => {
          const runId = await enterChildOf("nobody", after);
          await childElects(sessionKey, runId);
          expect(world.starts).toEqual([TASK]);
        },
      );

      type Elect = (
        args: Record<string, unknown>,
        authority?: AdmittedRunOperatorAuthority,
      ) => Promise<unknown>;
      /** Each enters a turn that a person is behind, with no client in its scope. */
      const enterRegistered = async (
        launchedBy: GatewayClient | AdmittedRunOperatorAuthority,
        stored: boolean,
      ): Promise<Elect> => {
        const key = childKey("registered");
        await ("connect" in launchedBy
          ? inScopeOf(launchedBy, () => launch(key, key))
          : inTurnOf(launchedBy, () => launch(key, key)));
        if (stored) {
          subagentRuns.clear();
        }
        sessionKey = key;
        return (args, authority) => elect(args, authority, key);
      };
      const enterChild = async (whose: "owner", after: string): Promise<Elect> => {
        const runId = await enterChildOf(whose, after);
        return (args, authority) => elect(args, authority, runId);
      };
      const lost = () => signedIn({ invalidated: true });
      const PATHS: Array<[string, () => Promise<Elect>]> = [
        [
          "a sub-agent whose run is not known",
          async () => {
            sessionKey = childKey("unknown");
            await childSession(sessionKey);
            return async (args, authority) => {
              const end = trackPersonTurn("gone", authority ? {} : undefined);
              await elect(args, authority, "gone");
              end();
            };
          },
        ],
        ["a registered sub-agent run without a source", () => enterRegistered(lost(), false)],
        ["a stored sub-agent run without a source", () => enterRegistered(lost(), true)],
        [
          "a job scheduled for a person",
          async () => {
            const run = createOperationalRunInstanceRef("scheduled-run");
            onTestFinished(
              bindScheduledExecutionContext(run, {
                requesterCeiling: { profileId: "someone", scopes: ["operator.write"], role: {} },
              } as unknown as ScheduledExecutionContext),
            );
            return (args, authority) =>
              elect(args, authority, undefined, { operationalRunInstance: run });
          },
        ],
        ["a child of an owner-bound delegate", () => enterChild("owner", "delay")],
        [
          "a child of an owner-bound delegate released after compaction",
          () => enterChild("owner", "compaction"),
        ],
      ];

      it.for(
        PATHS.flatMap(([name, enter]) =>
          (["at once", "after its delay", "after a restart"] as const).map(
            (when) => [name, when, enter] as const,
          ),
        ),
      )("starts no delegate without a person's authority: %s, %s", async ([, when, enter]) => {
        const electHere = await enter();
        await electHere({ task: TASK, delaySeconds: when === "at once" ? 0 : LATER });
        if (when !== "at once") {
          await dispatchDue();
          expect(await record(TASK)).toMatchObject({ status: "queued" });
          clearDelegateDispatchHedge(sessionKey);
          if (when === "after a restart") {
            killGateway();
          }
          await makeDue(TASK);
        }
        await (when === "after a restart" ? restartTwice() : dispatchDue());
        await dispatchDue();
        expect(world.starts).toEqual([]);
        expect(await record(TASK)).toMatchObject({
          status: "failed",
          failureReason: "owner-authority-unavailable",
        });
        await expectToldOnce(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG);
      });

      it.for(PATHS)("starts a present person's delegate exactly once: %s", async ([, enter]) => {
        const { authority } = await pairedPerson();
        const electHere = await enter();
        await electHere({ task: TASK, delaySeconds: LATER }, authority);
        clearDelegateDispatchHedge(sessionKey);
        await makeDue(TASK);
        await dispatchDue();
        await dispatchDue();
        await restartTwice();
        expect(world.starts).toEqual([TASK]);
        expect(await record(TASK)).toMatchObject({ status: "succeeded" });
        expect(await notices(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG)).toEqual([]);
      });

      it.for([false, true])(
        "starts a registered run's delegate once on its person's saved source (stored: %s)",
        async (stored) => {
          const electHere = await enterRegistered((await pairedPerson()).authority, stored);
          await electHere({ task: TASK, delaySeconds: LATER });
          clearDelegateDispatchHedge(sessionKey);
          await makeDue(TASK);
          await dispatchDue();
          await dispatchDue();
          await restartTwice();
          expect(world.starts).toEqual([TASK]);
        },
      );

      /** A message to the sub-agent's session, as a channel or the Gateway hands it over. */
      const message = (fields: Partial<MsgContext>): MsgContext => ({
        Body: "please publish the notes",
        BodyForAgent: "please publish the notes",
        BodyForCommands: "please publish the notes",
        Provider: "discord",
        Surface: "discord",
        OriginatingChannel: "discord",
        OriginatingTo: "channel:100",
        From: "channel:100",
        To: "channel:100",
        AccountId: "team",
        SessionKey: sessionKey,
        AgentId: "main",
        ...fields,
      });
      const fromHuman = (id = "555") => message({ SenderId: id, SenderIsBot: false });
      const fromTimer = () =>
        message({
          InternalTurnSource: "event",
          InputProvenance: { kind: "internal_system", sourceTool: "cron_execution" },
        });
      type TurnOptions = NonNullable<Parameters<typeof getReplyFromConfig>[1]>;
      type LaterTurn = () => Promise<{ ctx: MsgContext; options?: TurnOptions }>;
      /** The signed-in person's own chat message. */
      const signedInMessage = async () => {
        const { authority, device } = await pairedPerson();
        const ctx = message({ SenderId: undefined, SenderIsBot: false });
        prepareSessionParticipantInput(ctx, { type: "profile", id: authority.profileId });
        return { ctx, options: { operatorAuthority: authority } as TurnOptions, device };
      };
      /** In which the sub-agent's session delegates; then the delegate comes due. */
      async function laterTurnElects(turn: LaterTurn, client?: GatewayClient) {
        const { ctx, options } = await turn();
        world.starts.length = 0;
        electInTurn = { task: TASK, delaySeconds: LATER };
        const run = () => getReplyFromConfig(ctx, options ?? {}, config);
        await (client ? inScopeOf(client, run) : run());
        expect(electInTurn).toBeUndefined();
        await comesDue();
      }
      async function comesDue() {
        clearDelegateDispatchHedge(sessionKey);
        await makeDue(TASK);
        await dispatchDue();
        await dispatchDue();
      }
      /** The sub-agent this thread belonged to, and what is still saved of its run. */
      const THREADS = [
        ["its run removed", async () => {}],
        [
          "nobody's sub-agent, its run saved",
          () => inScopeOf(systemClient(), () => launch(sessionKey, "first-run")),
        ],
        [
          "somebody else's sub-agent, its run saved",
          () => inScopeOf(lost(), () => launch(sessionKey, "first-run")),
        ],
      ] as const;
      async function enterThread(thread: (typeof THREADS)[number]) {
        sessionKey = childKey("thread");
        world.reports = false;
        await childSession(sessionKey);
        await thread[1]();
        await mutateSubagentRuns(["first-run"], (rows) => {
          const run = rows.get("first-run");
          const postimages = new Map<string, SubagentRunRecord>();
          if (run) {
            const execution = {
              ...run.execution,
              status: "terminal" as const,
              endedAt: Date.now(),
            };
            postimages.set("first-run", { ...run, execution });
          }
          return { value: undefined, postimages };
        });
      }

      describe.each(THREADS)("a later turn in a sub-agent's session (%s)", (...thread) => {
        beforeEach(() => enterThread(thread));

        it("starts a person's delegate exactly once", async () => {
          await laterTurnElects(async () => ({ ctx: fromHuman() }));
          await restartTwice();
          expect(world.starts).toEqual([TASK]);
          expect(await notices(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG)).toEqual([]);
        });

        it("starts the delegate of a message from the channel's real ingress exactly once", async () => {
          await laterTurnElects(async () => ({ ctx: await fromIngress("900") }));
          // The sender the ingress admitted is who the turn delegates for.
          expect(authorities.at(-1)?.channelOwner).toMatchObject({ senderId: "900" });
          expect((await record(TASK))!.stateJson).toContain('"kind":"owner-bound"');
          await dispatchDue();
          expect(world.starts).toEqual([TASK]);
          expect(await record(TASK)).toMatchObject({ status: "succeeded" });
          expect(await notices(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG)).toEqual([]);
        });

        it("starts nothing for the same message when no sender comes with it, and says so once", async () => {
          await laterTurnElects(async () => ({ ctx: await fromIngress(undefined) }));
          expect(authorities.at(-1)).toBeUndefined();
          await expectRefusedOnce();
        });

        it("starts a signed-in person's delegate exactly once, on their own access", async () => {
          await laterTurnElects(signedInMessage);
          expect((await record(TASK))!.stateJson).toContain('"kind":"gateway"');
          await restartTwice();
          expect(world.starts).toEqual([TASK]);
        });

        it("starts nothing for a person without access, and says so once", async () => {
          await laterTurnElects(async () => ({ ctx: fromHuman() }), lost());
          await expectRefusedOnce();
        });

        it("starts nothing for a person whose access was removed meanwhile", async () => {
          const { device, ...turn } = await signedInMessage();
          electInTurn = { task: TASK, delaySeconds: LATER };
          await getReplyFromConfig(turn.ctx, turn.options, config);
          await removePairedDevice(device.deviceId);
          await comesDue();
          expect(world.starts).toEqual([]);
          expect((await record(TASK))!.failureReason).toMatch(/grant was revoked/u);
          await expectRefusalToldOnce();
        });

        it("keeps a person's delegate waiting while their Gateway is not there", async () => {
          const turn = await signedInMessage();
          electInTurn = { task: TASK, delaySeconds: LATER };
          await getReplyFromConfig(turn.ctx, turn.options, config);
          const instance = gateway;
          gateway = undefined;
          await comesDue();
          await expectWaiting();
          gateway = instance;
          await vi.waitFor(() => expect(world.starts).toEqual([TASK]), { timeout: 10_000 });
        });

        const wake = (): MsgContext =>
          message({
            Provider: "system",
            Surface: "system",
            OriginatingChannel: undefined,
            OriginatingTo: undefined,
            From: "system",
            To: "agent",
            AccountId: undefined,
          });
        const UNATTENDED: Array<[string, LaterTurn]> = [
          ["a timer", async () => ({ ctx: fromTimer() })],
          [
            "a timer on the session owner's authority",
            async () => ({
              ctx: fromTimer(),
              options: { operatorAuthority: (await pairedPerson()).authority } as TurnOptions,
            }),
          ],
          [
            "a continue_work wake",
            async () => ({ ctx: wake(), options: { continuationTrigger: "work-wake" } }),
          ],
          [
            "a continue_work wake on a person's authority",
            async () => ({
              ctx: wake(),
              options: {
                continuationTrigger: "work-wake",
                operatorAuthority: (await pairedPerson()).authority,
              } as TurnOptions,
            }),
          ],
          [
            "a message another session relayed",
            async () => ({
              ctx: message({
                SenderId: "555",
                InputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:main" },
              }),
            }),
          ],
          ["a bot", async () => ({ ctx: message({ SenderId: "556", SenderIsBot: true }) })],
          ["an unknown sender", async () => ({ ctx: message({}) })],
        ];
        it.for(UNATTENDED)("starts nothing for %s, and says so once", async ([, turn]) => {
          await laterTurnElects(turn);
          await expectRefusedOnce();
        });

        it.for([
          ["a timer's", fromTimer, false],
          ["a person's", fromHuman, true],
        ] as const)("decides a sub-agent's delegate by %s turn that started it", async (by) => {
          const [, input, starts] = by;
          const child = childKey("thread-child");
          const parent = sessionKey;
          electInTurn = { task: ORDINARY, delaySeconds: LATER };
          duringTurn = ({ runId }) =>
            inScopeOf(systemClient(), () => launch(child, child, parent, runId));
          await getReplyFromConfig(input(), {}, config);
          await childElects(child, child);
          if (starts) {
            expect(world.starts).toEqual([TASK]);
          } else {
            await expectRefusedOnce();
          }
        });

        it("never lets a lost run pass for the person writing beside it", async () => {
          const end = trackPersonTurn("persons-turn", {});
          await childElects(sessionKey, "lost-run");
          end();
          await expectRefusedOnce();
        });
      });

      describe.each([
        ["nobody's sub-agent", systemClient, true],
        ["a sub-agent that lost its person", lost, false],
      ] as const)(
        "a sub-agent's own run that goes on in a new turn (%s)",
        (_whose, scope, starts) => {
          const CONTINUED: Array<[string, (childSessionKey: string) => Promise<unknown>]> = [
            [
              "after a restart",
              async (childSessionKey) => {
                await changeRun((run) => ({
                  ...run,
                  execution: { ...run.execution, lifecycleGeneration: "previous-gateway" },
                }));
                return adoptRestartRetainedSubagentRun({ childSessionKey, runId: "second-run" });
              },
            ],
            [
              "once its own helpers are done",
              () =>
                replaceSubagentRunAfterSteerCore({
                  previousRunId: "first-run",
                  nextRunId: "second-run",
                }),
            ],
            [
              "once what it waited for has arrived",
              async (childSessionKey) => {
                await changeRun((run) => {
                  const draft = structuredClone(run);
                  markSubagentRunPausedAfterYield({ entry: draft, endedAt: Date.now() });
                  return draft;
                });
                return adoptPausedSubagentRunForFollowUp({
                  childSessionKey,
                  runId: "second-run",
                  task: "prepare the notes",
                });
              },
            ],
          ];
          const changeRun = (change: (run: SubagentRunRecord) => SubagentRunRecord) =>
            mutateSubagentRuns(["first-run"], (rows) => ({
              value: undefined,
              postimages: new Map([["first-run", change(rows.get("first-run")!)]]),
            }));

          it.for(CONTINUED)("decides its delegate as the run's own: %s", async ([, goOn]) => {
            const key = childKey("goes-on");
            await inScopeOf(scope(), () => launch(key, "first-run"));
            expect(await goOn(key)).toBe(true);
            expect([...subagentRuns.keys()]).toEqual(["second-run"]);
            await childElects(key, "second-run");
            if (starts) {
              await restartTwice();
              expect(world.starts).toEqual([TASK]);
              expect(await notices(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG)).toEqual([]);
            } else {
              await expectRefusedOnce();
            }
          });
        },
      );

      describe.each([
        ["nobody's sub-agent", systemClient, true],
        ["a sub-agent that lost its person", lost, false],
      ] as const)("a sub-agent that gets its helpers' results (%s)", (_whose, scope, starts) => {
        const turns: string[] = [];
        /** What the turn answered, where the announcement reads it back. */
        const answer = (runId: string, childSessionKey: string) =>
          appendTranscriptMessage(
            {
              agentId: "main",
              sessionKey: childSessionKey,
              sessionId: childSessionKey.split(":").at(-1)!,
            },
            {
              message: {
                role: "assistant",
                content: "Done so far.",
                stopReason: "stop",
                __openclaw: { runId },
              },
            },
          );
        /** The run ends as its turn does, with an answer. */
        const end = async (runId: string, childSessionKey: string) => {
          await answer(runId, childSessionKey);
          emitAgentEvent({
            runId,
            sessionKey: childSessionKey,
            stream: "lifecycle",
            data: {
              phase: "end",
              endedAt: Date.now(),
              terminalReply: { disposition: "visible", text: "Done so far." },
            },
          });
        };
        /** Its run ends while it waits for `helpers`; `startedIn` names the turns that asked them. */
        async function waitsFor(helpers: readonly string[], startedIn: readonly string[] = []) {
          const key = childKey("reviewer");
          turns.length = 0;
          await inScopeOf(scope(), () => launch(key, "first-run", undefined, undefined, true));
          for (const [index, helper] of helpers.entries()) {
            await inScopeOf(systemClient(), () =>
              launch(childKey(helper), helper, key, startedIn[index] ?? "first-run", true),
            );
          }
          await end("first-run", key);
          await vi.waitFor(
            () => expect(subagentRuns.get("first-run")?.wakeOnDescendantSettle).toBe(true),
            { timeout: 10_000 },
          );
          sessionKey = key;
          return key;
        }
        /** The model delegates in the `nth` turn that the results start in this session. */
        function delegatesInTurn(nth: number) {
          world.agentTurn = async (key, runId) => {
            if (key !== sessionKey) {
              return;
            }
            turns.push(runId);
            if (turns.length === nth) {
              // The run's record does not name this turn yet, however long the turn takes.
              expect(subagentRuns.has(runId)).toBe(false);
              // The result is here; no later report may claim what the test makes due.
              world.reports = false;
              await elect({ task: TASK, delaySeconds: LATER }, undefined, runId);
            }
            await answer(runId, key);
          };
        }
        async function expectDecidedAsItsOwn(restarted = false) {
          clearDelegateDispatchHedge(sessionKey);
          if (restarted) {
            killGateway();
          }
          await makeDue(TASK);
          await (restarted ? startGateway() : dispatchDue());
          await restartTwice();
          if (starts) {
            expect(world.starts).toEqual([TASK]);
            expect(await record(TASK)).toMatchObject({ status: "succeeded" });
            expect(await notices(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG)).toEqual([]);
          } else {
            await expectRefusedOnce();
          }
        }

        it.for([false, true])(
          "decides the delegate of the turn that gets its only helper's result as the run's own (after a restart: %s)",
          async (restarted) => {
            await waitsFor(["helper"]);
            delegatesInTurn(1);
            await end("helper", childKey("helper"));
            await vi.waitFor(async () => expect(await record(TASK)).toBeDefined(), {
              timeout: 10_000,
            });
            await expectDecidedAsItsOwn(restarted);
          },
        );

        it("starts nothing when the run is no longer saved as its helper's result arrives", async () => {
          await waitsFor(["helper"]);
          await mutateSubagentRuns(["first-run"], () => ({
            value: undefined,
            postimages: new Map([["first-run", null]]),
          }));
          delegatesInTurn(1);
          await end("helper", childKey("helper"));
          await vi.waitFor(async () => expect(await record(TASK)).toBeDefined(), {
            timeout: 10_000,
          });
          await comesDue();
          await expectRefusedOnce();
        });

        const patchRun = (runId: string, patch: Partial<SubagentRunRecord>) =>
          mutateSubagentRuns([runId], (rows) => ({
            value: undefined,
            postimages: new Map([[runId, { ...rows.get(runId)!, ...patch }]]),
          }));
        it("starts no turn for a helper's result once the run has given its own answer", async () => {
          await waitsFor(["helper"]);
          await patchRun("first-run", { cleanupCompletedAt: Date.now() });
          delegatesInTurn(1);
          await end("helper", childKey("helper"));
          await vi.waitFor(
            () => expect(subagentRuns.get("helper")?.cleanupCompletedAt).toBeTypeOf("number"),
            { timeout: 10_000 },
          );
          expect(turns).toEqual([]);
          expect(await record(TASK)).toBeUndefined();
        });

        // Two results still start a turn then; the run is over, so nobody answers for that turn.
        it.for([
          ["a helper that reports to it alone", { completionTarget: "parent" }, {}],
          ["a helper, in a thread of its own", {}, { spawnMode: "session" }],
        ] satisfies Array<[string, Partial<SubagentRunRecord>, Partial<SubagentRunRecord>]>)(
          "starts nothing in the turn that a result starts after the run's own answer: %s",
          async ([, helper, run]) => {
            await waitsFor(["helper"]);
            await patchRun("helper", helper);
            await patchRun("first-run", { ...run, cleanupCompletedAt: Date.now() });
            delegatesInTurn(1);
            await end("helper", childKey("helper"));
            await vi.waitFor(async () => expect(await record(TASK)).toBeDefined(), {
              timeout: 10_000,
            });
            await comesDue();
            await expectRefusedOnce();
          },
        );

        it("starts nothing for another session that names the run", async () => {
          await waitsFor(["helper"]);
          world.reports = false;
          sessionKey = childKey("other");
          await inScopeOf(systemClient(), () => launch(sessionKey, "other-run"));
          await elect({ task: TASK, delaySeconds: LATER }, undefined, "first-run");
          await comesDue();
          await expectRefusedOnce();
        });

        it("starts nothing for the result of a helper that another turn of its session asked for", async () => {
          await waitsFor(["helper", "other-helper"], ["first-run", "a-later-turn"]);
          delegatesInTurn(1);
          await end("other-helper", childKey("other-helper"));
          await vi.waitFor(async () => expect(await record(TASK)).toBeDefined(), {
            timeout: 10_000,
          });
          await comesDue();
          await expectRefusedOnce();
        });

        it("starts nothing for another session that names the turn that gets a helper's result", async () => {
          const reviewer = await waitsFor(["helper"]);
          const other = childKey("other");
          await inScopeOf(systemClient(), () => launch(other, "other-run"));
          world.agentTurn = async (key, runId) => {
            if (key === reviewer) {
              sessionKey = other;
              world.reports = false;
              await elect({ task: TASK, delaySeconds: LATER }, undefined, runId);
              await answer(runId, key);
            }
          };
          await end("helper", childKey("helper"));
          await vi.waitFor(
            async () => {
              expect(sessionKey).toBe(other);
              expect(await record(TASK)).toBeDefined();
            },
            { timeout: 10_000 },
          );
          await comesDue();
          await expectRefusedOnce();
        });

        it.for([
          ["the first of its two helpers' results", 1],
          ["the second of its two helpers' results", 2],
          ["both results once more, to go on with", 3],
        ] as const)(
          "decides the delegate of the turn that gets %s as the run's own",
          async ([, nth]) => {
            await waitsFor(["helper-a", "helper-b"]);
            delegatesInTurn(nth);
            await end("helper-a", childKey("helper-a"));
            await vi.waitFor(() => expect(turns).toHaveLength(1), { timeout: 10_000 });
            await end("helper-b", childKey("helper-b"));
            await vi.waitFor(async () => expect(await record(TASK)).toBeDefined(), {
              timeout: 10_000,
            });
            await expectDecidedAsItsOwn();
          },
        );
      });

      describe("two inputs in a sub-agent's session", () => {
        beforeEach(() => enterThread(THREADS[1]));
        const INPUTS = { person: fromHuman, timer: fromTimer };

        const turns = () =>
          runEmbeddedAgentMock.mock.calls.filter(([params]) => params.sessionKey === sessionKey)
            .length;
        /** What `arrive` does happens beside the turn of `first`, before that one delegates. */
        async function besideTurn(
          first: MsgContext,
          turnOptions: TurnOptions,
          arrive: (turn: RunEmbeddedAgentParams) => Promise<unknown>,
        ) {
          const atWork = Promise.withResolvers<RunEmbeddedAgentParams>();
          const arrived = Promise.withResolvers<void>();
          duringTurn = (params) => {
            atWork.resolve(params);
            return arrived.promise;
          };
          const turn = getReplyFromConfig(first, turnOptions, config);
          try {
            await arrive(await atWork.promise);
            expect(turns()).toBe(1);
          } finally {
            arrived.resolve();
            await turn;
          }
        }
        /** The turn of `first` delegates ORDINARY, the next one TASK. */
        async function queueBehind(first: MsgContext, behind: MsgContext[], mode: QueueMode) {
          const later: Array<Promise<unknown>> = [];
          electInTurn = { task: ORDINARY, delaySeconds: LATER };
          await besideTurn(first, {}, async () => {
            electInTurn = { task: TASK, delaySeconds: LATER };
            for (const ctx of behind) {
              later.push(getReplyFromConfig(ctx, { queueModeOverride: mode }, config));
              await sleep(200);
            }
          });
          await Promise.all(later);
          await vi.waitFor(
            async () => {
              expect(await record(TASK)).toBeDefined();
              // `dispatchDue` is a Gateway's start; it must not run beside a turn that is ending.
              expect(getSessionControllerOperation(sessionKey)).toBeUndefined();
            },
            { timeout: 10_000 },
          );
          world.starts.length = 0;
          clearDelegateDispatchHedge(sessionKey);
          await makeDue(ORDINARY);
          await makeDue(TASK);
          await dispatchDue();
          // The end of the later turn looks at due delegates too, and may have got there first.
          await vi.waitFor(
            async () => {
              for (const task of [ORDINARY, TASK]) {
                expect((await record(task))!.status).toMatch(/^(?:succeeded|failed)$/u);
              }
            },
            { timeout: 10_000 },
          );
          await dispatchDue();
        }
        it.for([
          ["timer", "person", "followup", TASK],
          ["timer", "person", "steer", TASK],
          ["person", "timer", "followup", ORDINARY],
          ["person", "timer", "steer", ORDINARY],
        ] as const)("judges a %s's turn and a %s's after it apart (%s)", async (inputs) => {
          const [one, two, mode, started] = inputs;
          await queueBehind(INPUTS[one](), [INPUTS[two]()], mode);
          expect(world.starts).toEqual([started]);
          expect(await notices(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG)).toHaveLength(1);
        });

        it.for([
          ["one person's messages in one turn", ["555", "555"], 2],
          ["two people's messages in a turn each", ["555", "777"], 3],
        ] as const)("answers %s, each on their own access", async ([, ids, expected]) => {
          await queueBehind(
            fromTimer(),
            ids.map((id) => fromHuman(id)),
            "collect",
          );
          await vi.waitFor(() => expect(turns()).toBe(expected), { timeout: 10_000 });
          expect(world.starts).toEqual([TASK]);
        });

        /** `steer` adds to the turn of `first`, which then delegates. */
        async function steerInto(
          first: MsgContext,
          steer: (operation: ReplyOperation, reached: Promise<void>) => Promise<unknown>,
          {
            turnOptions = {},
            confirmed = Promise.resolve(),
          }: { turnOptions?: TurnOptions; confirmed?: Promise<void> } = {},
        ) {
          const reached = vi.fn();
          const read = Promise.withResolvers<void>();
          electInTurn = { task: TASK, delaySeconds: LATER };
          await besideTurn(first, turnOptions, async (turn) => {
            const { replyOperation, runId, provider, model } = turn;
            await replyOperation!.bindToolAuthorityRouteAsync({
              provider: provider!,
              model: model!,
            });
            replyOperation!.attachBackend({
              kind: "embedded",
              runId,
              cancel() {},
              terminalReplyExpectation: turn.terminalReplyExpectation,
              supportsTranscriptCommitWait: true,
              messageInjectionV2: {
                version: 2,
                isAvailable: () => true,
                queueMessage: async (text, options) => {
                  reached(text);
                  read.resolve();
                  await confirmed;
                  options?.onQueueAccepted?.(true);
                },
              },
            });
            await steer(replyOperation!, read.promise);
          });
          expect(reached).toHaveBeenCalledOnce();
          expect(turns()).toBe(1);
          world.starts.length = 0;
          await comesDue();
        }
        /** What another part of the Gateway puts into a running turn. */
        const inject =
          (text: string, options: ReplyMessageInjectionOptions) =>
          async (operation: ReplyOperation) => {
            const target = captureReplyMessageInjectionTarget(operation, options.childReport);
            const attempt = await beginReplyMessageInjectionTarget(target!, text, options);
            expect(await attempt.acceptance).toBe(true);
          };

        it("lets a person add to their own turn", async () => {
          await steerInto(fromHuman(), () =>
            getReplyFromConfig(
              { ...fromHuman(), MessageSid: "second-message" },
              { queueModeOverride: "steer" },
              config,
            ),
          );
          expect(world.starts).toEqual([TASK]);
        });
        it("starts nothing for a person's turn that a sub-agent's report joined", async () => {
          await steerInto(fromHuman(), inject("the notes are ready", { childReport: true }));
          await expectRefusedOnce();
        });
        it("starts nothing for a person's turn that a relayed message joined", async () => {
          await steerInto(fromHuman(), inject("publish them now", {}));
          await expectRefusedOnce();
        });
        it("starts nothing for a timer's turn that a person joined", async () => {
          await steerInto(fromTimer(), inject("publish them now", { fromPerson: HUMAN }));
          await expectRefusedOnce();
        });

        /** What `fromHuman` is to the turn. */
        const HUMAN = JSON.stringify(["discord", "team", "555"]);
        it("starts nothing for a person's turn that an unknown sender joined", async () => {
          await steerInto(fromHuman(), inject("publish them now", { fromPerson: undefined }));
          await expectRefusedOnce();
        });
        it.for([
          ["a known one", HUMAN],
          ["another unknown one", undefined],
        ])("starts nothing for an unknown person's turn that %s joined", async ([, fromPerson]) => {
          const ctx = message({ SenderId: undefined });
          const { authority } = await pairedPerson();
          prepareSessionParticipantInput(ctx, { type: "profile", id: authority.profileId });
          await steerInto(ctx, inject("publish them now", { fromPerson }));
          await expectRefusedOnce();
        });
        it("starts nothing when the model delegates before a joined message is confirmed", async () => {
          const confirmed = Promise.withResolvers<void>();
          let acceptance: Promise<boolean> | undefined;
          await steerInto(
            fromHuman(),
            async (operation, reached) => {
              const target = captureReplyMessageInjectionTarget(operation);
              const attempt = await beginReplyMessageInjectionTarget(target!, "publish them", {});
              acceptance = attempt.acceptance;
              await reached;
            },
            { confirmed: confirmed.promise },
          );
          confirmed.resolve();
          expect(await acceptance).toBe(true);
          await expectRefusedOnce();
        });

        /** Typed in a chat window, as `chat.send` hands it to the running turn. */
        const typed =
          (operatorAuthority: AdmittedRunOperatorAuthority) =>
          async (operation: ReplyOperation) => {
            const storePath = resolveSessionStorePathCore(config.session?.store, {
              agentId: "main",
            });
            const row = await readContinuationSession({ sessionKey, storePath });
            const input = reserveSessionControllerSource(sessionKey, {
              policy: { mode: "steer" },
              target: captureSessionTarget({
                storeScope: storePath,
                agentId: "main",
                sessionKey,
                incarnation: row!.sessionId,
              }),
            });
            const webchat = { Provider: "webchat", Surface: "webchat" } as const;
            const ctx: RuntimeMsgContext = {
              ...message({ ...webchat, OriginatingChannel: "webchat" }),
              TypedInChatWindow: true,
            };
            const begin = vi.spyOn(messageJoin, "prepareReplyMessageContinuation");
            const start = createChatSendMessageInjectionStarter({
              target: captureReplyMessageInjectionTarget(operation),
              sourceRef: { input, adapter: { scope: storePath } },
              abortSignal: new AbortController().signal,
              request: { p: {}, rawMessage: ctx.Body, supportsTaskSuggestions: false },
              session: {
                agentId: "main",
                cfg: config,
                clientRunId: "typed",
                entry: row,
                sessionKey,
                storePath,
              },
              turn: {
                ctx,
                isInternalTextSlashCommandTurn: false,
                replyOptionImages: [],
                replyOptionMedia: [],
              },
              imageOrder: [],
              userTurnTranscriptRecorder: {},
              logGateway: { warn: vi.fn() },
              operatorAuthority,
            } as unknown as Parameters<typeof createChatSendMessageInjectionStarter>[0]);
            const attempt = await start();
            expect(await begin.mock.results[0]!.value).toMatchObject({ kind: "prepared" });
            expect(await attempt?.acceptance).toBe(true);
            retireSessionControllerInput(input);
          };
        it("lets a signed-in person add to their own turn from a chat window", async () => {
          const turn = await signedInMessage();
          await steerInto(turn.ctx, typed(turn.options.operatorAuthority!), {
            turnOptions: turn.options,
          });
          expect(world.starts).toEqual([TASK]);
        });
        it.for(["another person", "the shared sign-in"] as const)(
          "starts nothing for a signed-in person's turn that %s joined from a chat window",
          async (who) => {
            const turn = await signedInMessage();
            const other = await signInOther(who === "the shared sign-in");
            await steerInto(turn.ctx, typed(other), { turnOptions: turn.options });
            await expectRefusedOnce();
          },
        );
      });

      it("starts a command owner's delegate in the process that accepted it", async () => {
        await ownerTurn({ task: TASK });
        await vi.waitFor(() => expect(world.starts).toEqual([TASK]), { timeout: 10_000 });
        await ownerTurn({ task: "send the letter", delaySeconds: LATER });
        await makeDue("send the letter");
        await dispatchDue();
        expect(world.starts).toEqual([TASK, "send the letter"]);
        expect(await notices("[continuation:")).toEqual([]);
      });

      it("refuses it in the same process once that authority is gone", async () => {
        await ownerTurn({ task: TASK, delaySeconds: LATER });
        await makeDue(TASK);
        resetLiveDelegateAuthoritiesForTests();
        await dispatchDue();
        await dispatchDue();
        expect(world.starts).toEqual([]);
        expect(await record(TASK)).toMatchObject({ status: "failed" });
        await expectToldOnce(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG);
      });

      it("holds a delegate that cannot say, and starts the ordinary one beside it", async () => {
        await ownerTurn({ task: TASK, delaySeconds: LATER });
        await elect({ task: ORDINARY, delaySeconds: LATER });
        killGateway();
        await makeDue(TASK);
        await unmark(TASK);
        await makeDue(ORDINARY);
        await restartTwice();
        expect(world.starts).toEqual([ORDINARY]);
        const held = (await record(TASK))!;
        expect(held).toMatchObject({
          status: "failed",
          endedAt: Number.MAX_SAFE_INTEGER,
          ownerSessionKey: sessionKey,
        });
        expect(held.failureReason).toContain("whose authority");
        expect(held.stateJson).toContain(TASK);
        expect(getContinuationDelegateQueueDepths(sessionKey).totalQueued).toBe(0);
        expect(prompts).toHaveLength(1);
        await expectToldOnce(UNMARKED_DELEGATE_HELD_TAG);
        await restartTwice();
        expect(world.starts).toEqual([ORDINARY]);
        expect(await record(TASK)).toEqual(held);
        expect(await notices(UNMARKED_DELEGATE_HELD_TAG)).toEqual([]);
        // Whoever was told can find it and end it; ending it starts nothing.
        expect(
          (await listHeldBracketElections({ sessionKey, agentId: "main" })).map(
            (saved) => saved.recordId,
          ),
        ).toEqual([held.recordId]);
        const reconcile = (requesterKey: string) =>
          reconcileBracketElection({
            recordId: held.recordId,
            requester: { sessionKey: requesterKey, agentId: "main" },
          });
        expect(await reconcile("agent:main:someone-else")).toBe("denied");
        expect(await reconcile(sessionKey)).toBe("reconciled");
        expect(await record(TASK)).toMatchObject({ status: "cancelled" });
        expect(world.starts).toEqual([ORDINARY]);
      });

      it("leaves a chain's last slot and its cost to a fresh delegate", async () => {
        await elect({ task: TASK, delaySeconds: LATER });
        const before = entry()!;
        await replaceSessionEntry(
          { agentId: "main", sessionKey },
          {
            ...before,
            continuationChainId: `chain-${sequence}`,
            continuationChainCount: MAX_CHAIN - 1,
            continuationChainStartedAt: Date.now(),
            continuationChainTokens: 1_000,
          },
        );
        await unmark(TASK);
        await annotateQueuedDelegatesChainTokensFold(
          sessionKey,
          500,
          { queuedCreatedAtOrBefore: Date.now() },
          `continuation-fold-${sequence}`,
        );
        killGateway();
        await restartTwice();
        expect(world.starts).toEqual([]);
        // The held row took no slot, and the turns behind it are charged once, not refunded.
        expect(entry()).toMatchObject({
          continuationChainCount: MAX_CHAIN - 1,
          continuationChainTokens: 1_500,
        });
        await elect({ task: ORDINARY });
        await dispatchDue();
        expect(world.starts).toEqual([ORDINARY]);
        expect(entry()).toMatchObject({
          continuationChainCount: MAX_CHAIN,
          continuationChainTokens: 1_500,
        });
        expect(await record(TASK)).toMatchObject({ endedAt: Number.MAX_SAFE_INTEGER });
        // The slot was the last one.
        await elect({ task: "one too many" });
        await dispatchDue();
        expect(world.starts).toEqual([ORDINARY]);
      });

      it.for(["owner-bound", "ordinary", "unmarked"] as const)(
        "decides a delegate released after compaction by its own record: %s",
        async (basis) => {
          const args = { task: TASK, mode: "post-compaction" };
          await (basis === "owner-bound" ? ownerTurn(args) : elect(args));
          await release();
          if (basis === "unmarked") {
            await unmark(TASK);
          }
          await restartTwice();
          expect(world.starts).toEqual(basis === "ordinary" ? [TASK] : []);
          expect(await notices("[continuation:")).toHaveLength(basis === "ordinary" ? 0 : 1);
          if (basis !== "ordinary") {
            await expectToldOnce(
              basis === "unmarked"
                ? UNMARKED_DELEGATE_HELD_TAG
                : CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG,
            );
          }
        },
      );
      /** What the release after a compaction commits, before anything delivers it. */
      async function release() {
        const [claimed] = await claimStagedPostCompactionDelegates(sessionKey);
        const now = entry();
        await expect(
          releaseStagedPostCompactionDelegateToQueue({
            sessionKey,
            delegate: toSessionPostCompactionDelegate(claimed!),
            sourceSessionId: now!.sessionId,
            sourceLifecycleRevision: now!.lifecycleRevision,
            sourceOwnerAbsent: true,
            sequence: 0,
          }),
        ).resolves.toMatchObject({ released: true });
      }

      /** A signed-in person's delegate, staged for after the next compaction. */
      async function stageAsPerson() {
        const person = await pairedPerson();
        await elect({ task: TASK, mode: "post-compaction" }, person.authority);
        return person;
      }
      const released = async () =>
        (await loadPendingSessionDeliveries(captureOpenClawStateWorkerContext())).filter(
          (waiting) =>
            waiting.sessionKey === sessionKey && waiting.kind === "postCompactionDelegate",
        );
      async function expectStagedRefused() {
        await drainQueue();
        expect(world.starts).toEqual([]);
        expect(await released()).toEqual([]);
        // A released record is handed off for good; it only notes what became of its entry.
        expect((await record(TASK))!.phase).toContain("owner-authority-unavailable");
        expect(await notices("[continuation:")).toHaveLength(1);
        await expectToldOnce(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG);
        await restartTwice();
        expect(world.starts).toEqual([]);
        expect(await notices("[continuation:")).toEqual([]);
      }

      it.for([
        ["in the same process", drainQueue],
        ["after a restart", restartTwice],
      ] as const)(
        "starts a signed-in person's delegate released after compaction exactly once, %s",
        async ([, deliver]) => {
          await stageAsPerson();
          await release();
          await deliver();
          await drainQueue();
          expect(world.starts).toEqual([TASK]);
          expect(await released()).toEqual([]);
          expect(await notices("[continuation:")).toEqual([]);
          const { createdAt, stateJson } = (await record(TASK))!;
          expect(JSON.parse(stateJson).dispatchGrant).toMatchObject({
            source: { kind: "gateway" },
            expiresAt: createdAt + POST_COMPACTION_DELEGATE_TTL_MS,
          });
        },
      );

      it.for([
        ["while it is staged", false, false],
        ["while it is staged, over a restart", false, true],
        ["once it is released", true, false],
        ["once it is released, over a restart", true, true],
      ] as const)(
        "refuses a delegate staged for after a compaction whose person lost access %s, and says so once",
        async ([, alreadyReleased, restart]) => {
          const { device } = await stageAsPerson();
          if (alreadyReleased) {
            await release();
          }
          await removePairedDevice(device.deviceId);
          if (restart) {
            await restartTwice();
          }
          if (!alreadyReleased) {
            await release();
          }
          await expectStagedRefused();
        },
      );

      it("keeps a released delegate waiting for a Gateway that is not there", async () => {
        await stageAsPerson();
        await release();
        const instance = gateway;
        gateway = undefined;
        await drainQueue();
        await drainQueue();
        expect(world.starts).toEqual([]);
        expect(await released()).toHaveLength(1);
        expect(await notices("[continuation:")).toEqual([]);
        gateway = instance;
        await drainQueue();
        await drainQueue();
        expect(world.starts).toEqual([TASK]);
        expect(await released()).toEqual([]);
      });

      it("refuses a staged delegate that only says it was an operator's, and says so once", async () => {
        await stageAsPerson();
        // What a build that did not save the operator's source left.
        await rewrite(TASK, (state) => ({
          ...state,
          dispatchGrant: {
            source: { kind: "operator-staged" },
            ownerSessionKey: sessionKey,
            expiresAt: Number.MAX_SAFE_INTEGER,
          },
        }));
        await release();
        await expectStagedRefused();
      });

      it.for(["still has", "has lost"] as const)(
        "asks for the access a person %s at the delegate of a child started after compaction",
        async (access) => {
          const runId = await enterChildOf("operator", "compaction");
          const { device } = await pairedPerson();
          if (access === "has lost") {
            await removePairedDevice(device.deviceId);
          }
          await elect({ task: TASK, delaySeconds: LATER }, undefined, runId);
          await makeDue(TASK);
          await dispatchDue();
          await dispatchDue();
          expect(world.starts).toEqual(access === "still has" ? [TASK] : []);
        },
      );

      it("starts an owner's delegate released after compaction in the same process", async () => {
        await ownerTurn({ task: TASK, mode: "post-compaction" });
        await release();
        await drainQueue();
        await drainQueue();
        expect(world.starts).toEqual([TASK]);
        expect(await notices("[continuation:")).toEqual([]);
        expect(isLiveDelegateAuthorityHeld((await record(TASK))!.recordId)).toBe(false);
      });

      describe("messages that waited for a running turn", () => {
        /** More messages of one sender than the admission evidence of one turn can hold. */
        const MANY = 17;
        /** As with `logging.audit.executionIdentity`: each message carries proof of its sender. */
        const audit = createChannelAdmissionAudit({ enabled: true });
        /** Who writes, whether the channel only asserts it, and how many messages share a turn. */
        const WHO = {
          "an owner who wrote beside someone else": [["900", "902"], "verified", [1, 1]],
          "an asserted owner who wrote beside someone else": [["900", "902"], "asserted", [1, 1]],
          "an asserted owner who wrote twice": [["900", "900"], "asserted", [2]],
          "an asserted owner who wrote many times": [
            Array.from({ length: MANY }, () => "900"),
            "asserted",
            [MANY],
          ],
          "someone who owns nothing and wrote many times": [
            Array.from({ length: MANY }, () => "902"),
            "verified",
            [MANY],
          ],
        } satisfies Record<string, [string[], "verified" | "asserted", number[]]>;
        const OWNERS = [
          "an owner who wrote beside someone else",
          "an asserted owner who wrote beside someone else",
          "an asserted owner who wrote twice",
          "an asserted owner who wrote many times",
        ] as const;
        const HOW = ["the tool", "a bracket"] as const;
        const KIND = ["timed", "staged"] as const;
        /** The real queue decides who shares a turn; the turn of the first sender delegates. */
        async function answerAfterTurn(
          senderIds: readonly string[],
          authentication: "verified" | "asserted",
          how: (typeof HOW)[number],
          kind: (typeof KIND)[number],
        ) {
          const about = (index: number) => `see to matter number ${index} of them`;
          const waiting: Array<Promise<unknown>> = [];
          gateway!.channelAdmissionAudit = audit;
          electInTurn = { task: ORDINARY, delaySeconds: LATER };
          const atWork = Promise.withResolvers<void>();
          const arrived = Promise.withResolvers<void>();
          duringTurn = () => {
            atWork.resolve();
            return arrived.promise;
          };
          const running = getReplyFromConfig(await fromIngress("901"), {}, config);
          await atWork.promise;
          // Sent from outside the running turn, as a channel does.
          for (const [index, senderId] of senderIds.entries()) {
            waiting.push(
              getReplyFromConfig(
                await fromIngress(senderId, about(index), authentication),
                { queueModeOverride: "collect" },
                config,
              ),
            );
            await sleep(60);
          }
          electWhenAsked = {
            about: about(0),
            ...(how === "the tool"
              ? {
                  args: {
                    task: TASK,
                    ...(kind === "timed" ? { delaySeconds: LATER } : { mode: "post-compaction" }),
                  },
                }
              : {
                  bracket: `On it.\n[[CONTINUE_DELEGATE: ${TASK} ${kind === "timed" ? `+${LATER}s` : "| post-compaction"}]]`,
                }),
          };
          arrived.resolve();
          await running;
          await Promise.all(waiting);
          await vi.waitFor(
            async () => {
              expect(await record(TASK)).toBeDefined();
              expect(getSessionControllerOperation(sessionKey)).toBeUndefined();
              expect(prompts.join("\n")).toContain(about(senderIds.length - 1));
            },
            { timeout: 20_000 },
          );
          return prompts.slice(1).map((prompt) => prompt.split("see to matter number").length - 1);
        }
        it.for(
          (["keeps", "loses"] as const).flatMap((access) =>
            (["in the same process", "after a restart"] as const).flatMap((when) =>
              (access === "keeps" ? (Object.keys(WHO) as Array<keyof typeof WHO>) : OWNERS).flatMap(
                (who) =>
                  HOW.flatMap((how) => KIND.map((kind) => [who, how, kind, access, when] as const)),
              ),
            ),
          ),
        )(
          "decides the delegate of %s, asked with %s, %s, when the owner %s access, %s",
          async ([who, how, kind, access, when]) => {
            const [senders, authentication, turnsOf] = WHO[who];
            expect(await answerAfterTurn(senders, authentication, how, kind)).toEqual(turnsOf);
            world.starts.length = 0;
            world.rights.length = 0;
            if (when === "after a restart") {
              killGateway();
            }
            if (access === "loses") {
              config = { ...config, commands: { ownerAllowFrom: [] } };
              setRuntimeConfigSnapshot(config);
            }
            if (kind === "timed") {
              clearDelegateDispatchHedge(sessionKey);
              await makeDue(TASK);
            }
            if (when === "after a restart") {
              await restartTwice();
            }
            if (kind === "timed") {
              await dispatchDue();
              await dispatchDue();
            } else {
              await release();
              await drainQueue();
              await drainQueue();
            }
            // A verified owner's delegate lives with this process, as in a turn of their own.
            const refused =
              access === "loses" ||
              (who === "an owner who wrote beside someone else" && when === "after a restart");
            expect(world.starts.filter((task) => task === TASK)).toEqual(refused ? [] : [TASK]);
            expect(await notices(CONTINUATION_DELEGATE_REFUSED_NOTICE_TAG)).toHaveLength(
              refused ? 1 : 0,
            );
            // Nobody's rights come with it, whoever's access let it start.
            expect(world.rights.filter((scopes) => scopes !== undefined)).toEqual([]);
          },
        );

        it("starts an asserted owner's delegate at once, without owner rights", async () => {
          world.rights.length = 0;
          electInTurn = { task: TASK };
          await getReplyFromConfig(await fromIngress("900", undefined, "asserted"), {}, config);
          await vi.waitFor(() => expect(world.starts).toEqual([TASK]), { timeout: 10_000 });
          expect(world.rights).toEqual([undefined]);
          expect((await record(TASK))?.stateJson).toContain('"kind":"start-only"');
        });

        it("refuses what the child of a delegate that only needed the owner's access asks for", async () => {
          const started: string[] = [];
          world.register = async (key, runId) => {
            usedSessions.add(key);
            started.push(key, runId);
            await launch(key, runId);
          };
          const [senders, authentication] = WHO["an asserted owner who wrote many times"];
          await answerAfterTurn(senders, authentication, "the tool", "timed");
          started.length = 0;
          clearDelegateDispatchHedge(sessionKey);
          await makeDue(TASK);
          await dispatchDue();
          expect(started).toHaveLength(2);
          world.register = undefined;
          await childElects(started[0]!, started[1]!);
          await expectRefusedOnce();
        });
      });

      it("holds an unmarked staged delegate instead of releasing it", async () => {
        await elect({ task: TASK, mode: "post-compaction" });
        await unmark(TASK);
        expect(await claimStagedPostCompactionDelegates(sessionKey)).toEqual([]);
        expect(await consumePendingDelegates(sessionKey)).toEqual([]);
        expect(await record(TASK)).toMatchObject({ endedAt: Number.MAX_SAFE_INTEGER });
        await restartTwice();
        expect(world.starts).toEqual([]);
        await expectToldOnce(UNMARKED_DELEGATE_HELD_TAG);
      });
    });
  }
});
