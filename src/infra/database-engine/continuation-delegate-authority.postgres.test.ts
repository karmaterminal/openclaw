// What a delegate was accepted under, over a Gateway restart: on a person's authority it is refused,
// under the agent's own policy it starts once, and a record that cannot say is held. Databases,
// workers, main-thread guard, custody boot, reply admission and the notice queue are real; the model
// and the child are scripted. The SQLite pair runs the same scenarios.
import "../../test-utils/prepare-compiled-subprocesses.js";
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
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { coordinateSubagentContinuation } from "../../agents/subagent-announce.continuation.runtime.js";
import { subagentRuns } from "../../agents/subagents/registry/subagent-registry-memory.js";
import { createContinueDelegateTool } from "../../agents/tools/continue-delegate-tool.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import {
  listHeldBracketElections,
  reconcileBracketElection,
} from "../../auto-reply/continuation/bracket-election-quarantine.js";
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
  consumePendingDelegates,
  enqueuePendingDelegate,
} from "../../auto-reply/continuation/delegate-store.js";
import { resetContinueDelegateTurnAdmissionForTests } from "../../auto-reply/continuation/delegate-turn-admission.js";
import {
  describeHeldRecordFiles,
  UNMARKED_DELEGATE_HELD_TAG,
} from "../../auto-reply/continuation/delegate-unmarked-hold.js";
import { rearmKeptContinuations } from "../../auto-reply/continuation/session-reset.js";
import { getReplyFromConfig } from "../../auto-reply/reply/get-reply.js";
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
import { loadSessionEntry, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { publishSystemEventStoreConfig } from "../../config/sessions/session-store-path.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureAgentTurnPrincipal } from "../../gateway/agent-turn/principal.js";
import { captureGatewayAuthPolicy } from "../../gateway/auth-policy.js";
import { prepareGatewayOperatorRunAuthority } from "../../gateway/operator-run-authority.js";
import {
  pairedOperator,
  persistDevices,
} from "../../gateway/operator-run-recovery.test-support.js";
import { runWithOperatorToolGatewayAuthority } from "../../gateway/operator-tool-gateway-authority.js";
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
import { getActiveContinuationTurnContext } from "../../state/continuation-turn-context-store.js";
import {
  promoteActiveContinuationTurn,
  runWithAdoptedContinuationTurnContext,
  settleActiveContinuationTurn,
} from "../../state/continuation-turn-context.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { resolveAuthenticatedDeviceTokenIdentity } from "../device-pairing-identity.js";
import { loadPairedDevicePairingStoreRecordReadOnly } from "../device-pairing-store-readonly.js";
import { removePairedDevice } from "../device-pairing.js";
import { recoverPendingSessionDeliveries } from "../session-delivery-queue-recovery.js";
import { loadPendingSessionDeliveries } from "../session-delivery-queue-storage.js";
import { resetSystemEventsForTest } from "../system-events.js";
import { installDatabaseProcessRole, withEngineStoreAdmission } from "./admission-scope.js";
import {
  mixedAgentConnection,
  mixedAgentPairs,
  useMixedAgentPair,
} from "./mixed-agent.conformance.test-support.js";

const world = vi.hoisted(() => ({ starts: [] as string[] }));

// mock-isolation: No child runs; the test counts what was asked for.
vi.mock("../../agents/subagents/spawn/subagent-spawn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/subagents/spawn/subagent-spawn.js")>()),
  spawnSubagentDirect: async (params: { task: string; continuationChildRunId?: string }) => {
    world.starts.push(params.task.replace(/^.*: /u, ""));
    const runId = params.continuationChildRunId!;
    return { status: "accepted", childSessionKey: `agent:main:subagent:${runId}`, runId };
  },
}));
// mock-isolation: Synthetic model decisions; admission, queue, custody and the notice stay real.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const runEmbeddedAgentMock = vi.mocked(runEmbeddedAgent);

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
  for (const { stateEngine, agentEngine } of mixedAgentPairs) {
    describe(`${stateEngine} state, ${agentEngine} agent`, () => {
      const pair = useMixedAgentPair(stateEngine, agentEngine);
      const prompts: string[] = [];
      const authorities: Array<AdmittedRunOperatorAuthority | undefined> = [];
      /** The next turn calls continue_delegate with these. */
      let electInTurn: Record<string, unknown> | undefined;
      let config: OpenClawConfig;
      let gateway: GatewayRequestContext | undefined;
      let sessionKey = "";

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
          if (electInTurn) {
            const args = electInTurn;
            electInTurn = undefined;
            await elect(args, authority, params.runId);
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
                payloads: [],
                meta: { durationMs: 1, terminalReply: { disposition: "silent" as const } },
              };
            },
          );
        });
        sessionKey = await freshSession();
        await startGateway();
      });
      async function freshSession() {
        const key = `agent:main:delegate-authority-${++sequence}`;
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
      afterEach(() => {
        killGateway();
        resetPluginRuntimeStateForTest();
        runEmbeddedAgentMock.mockReset();
        vi.restoreAllMocks();
        prompts.length = 0;
        authorities.length = 0;
        world.starts.length = 0;
        electInTurn = undefined;
      });

      /** The process ends: every timer, claim and authority in memory is gone. */
      function killGateway() {
        resetDelegateDispatchHedgesForTests();
        resetContinueDelegateTurnAdmissionForTests();
        resetLiveDelegateAuthoritiesForTests();
        resetContinuationWakesForTest();
        resetSystemEventsForTest();
        resetGatewayWorkAdmission();
        resetContinuationCustodyProjection();
        gateway = undefined;
      }
      async function startGateway() {
        const instance = createContext([], () => config);
        instance.resolveGatewayContext = () => (gateway === instance ? instance : undefined);
        gateway = instance;
        await runContinuationCustodyBoot({
          armedAt: Date.now(),
          resolveGatewayContext: () => gateway,
          whenSubagentRegistryActivated: async () => {},
        });
        await drainQueue();
      }
      async function drainQueue() {
        await recoverPendingSessionDeliveries({
          deliver: (entry) => deliverQueuedSessionDelivery({ deps: {} as never, entry }),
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
      ) =>
        withGatewayToolCallerIdentity(
          {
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
      /** A turn of the Discord command owner in which the model delegates. */
      async function ownerTurn(args: Record<string, unknown>) {
        const host = createHostIngressFixture("discord", config, {
          resolveGatewayContext: () => gateway,
        });
        const message = ingressMessage("discord", sessionKey, "900", {
          accountId: "team",
          message: { rawBody: "please publish the notes later" },
        });
        const channelIngress = await host.ingress.resolveStable(
          ingressInput(message, { identity: { authentication: "verified" } }),
        );
        electInTurn = args;
        await getReplyFromConfig(host.buildContext({ ...message, channelIngress }), {}, config);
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
        const before = prompts.length;
        await say("are you there?");
        await say("and now?");
        expect(shown(tag).slice(before)).toEqual([1, 0]);
        expect(await notices(tag)).toEqual([]);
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
      /** The tool, in a turn whose request came in on `client`. */
      const electOn = (client: GatewayClient, args: Record<string, unknown>) =>
        withPluginRuntimeGatewayRequestScope(
          {
            client,
            context: gateway!,
            resolveGatewayContext: gateway!.resolveGatewayContext,
            isWebchatConnect: () => false,
          },
          () => elect(args),
        );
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
      async function pairedPerson() {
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
      async function electAsPerson(delaySeconds = LATER) {
        const person = await pairedPerson();
        await elect({ task: TASK, delaySeconds }, person.authority);
        expect((await record(TASK))!.stateJson).toContain('"kind":"gateway"');
        return person;
      }
      /** The refusal is one line of the session's next turn, and of no later one. */
      async function expectRefusalToldOnce(reason: string) {
        const before = prompts.length;
        await say("are you there?");
        await say("and now?");
        expect(shown(reason).slice(before)).toEqual([1, 0]);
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
        await expectRefusalToldOnce("grant expired");
      });

      it("refuses the delegate of a person whose device was removed, and says so once", async () => {
        const { device } = await electAsPerson();
        await removePairedDevice(device.deviceId);
        await makeDue(TASK);
        await dispatchDue();
        await askedAgain();
        expect(world.starts).toEqual([]);
        const ended = await record(TASK);
        expect(ended).toMatchObject({ status: "failed" });
        expect(ended!.failureReason).toMatch(/grant was revoked/u);
        await expectRefusalToldOnce("grant was revoked");
      });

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
      const complete = (task: string, requester = "agent:main:main", bound = true) =>
        coordinateSubagentContinuation({
          cfg: config,
          childSessionKey: sessionKey,
          childAgentId: "main",
          childRunId: `child-${sequence}`,
          targetRequesterSessionKey: requester,
          targetRequesterAgentId: "main",
          task,
          findings: "done",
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
        await expectRefusalToldOnce("grant was revoked");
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

      it("starts an owner's delegate released after compaction in the same process", async () => {
        await ownerTurn({ task: TASK, mode: "post-compaction" });
        await release();
        await drainQueue();
        await drainQueue();
        expect(world.starts).toEqual([TASK]);
        expect(await notices("[continuation:")).toEqual([]);
        expect(isLiveDelegateAuthorityHeld((await record(TASK))!.recordId)).toBe(false);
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
