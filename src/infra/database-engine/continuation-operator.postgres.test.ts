// A continue_work wake that belongs to a person, over a Gateway restart. Databases, workers,
// main-thread guard, custody boot, admission, reply admission and the notice queue are real; only
// the model is scripted. The SQLite pair runs the same scenarios.
import "../../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import {
  admitModelTurn,
  completionConfig,
} from "../../agents/bash-tools.lifecycle.test-support.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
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
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { publishSystemEventStoreConfig } from "../../config/sessions/session-store-path.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureAgentTurnPrincipal } from "../../gateway/agent-turn/principal.js";
import { captureGatewayAuthPolicy } from "../../gateway/auth-policy.js";
import { operatorRefusalText } from "../../gateway/operator-refusal.js";
import { prepareGatewayOperatorRunAuthority } from "../../gateway/operator-run-authority.js";
import {
  pairedOperator,
  persistDevices,
} from "../../gateway/operator-run-recovery.test-support.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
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
          const operatorAuthority =
            readRunOperatorAuthority(params) ??
            getPluginRuntimeGatewayRequestScope()?.client?.internal?.operatorRunAuthority;
          authorities.push(operatorAuthority);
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
        electInTurn = undefined;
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
      async function elect(operatorContinuation: ContinueWorkRequest["operatorContinuation"]) {
        await expect(
          scheduleContinuationWork({
            sessionKey,
            chainState: {
              currentChainCount: 0,
              chainStartedAt: Date.now(),
              accumulatedChainTokens: 0,
            },
            request: { reason: "finish the report", delaySeconds: 300, operatorContinuation },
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
              // Long enough to outlive the process; a test brings the due time forward.
              delaySeconds: 300,
            }),
        );
      async function electAs(operatorAuthority: AdmittedRunOperatorAuthority) {
        const requests: ContinueWorkRequest[] = [];
        await callContinueWork("finish the report", operatorAuthority, {
          requestContinuation: (request) => {
            requests.push(request);
          },
        });
        await elect(requests[0]!.operatorContinuation);
      }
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
        return { profileId: profile.id, device, authority: captured!.authority };
      }
      const record = async (reason = "finish the report") =>
        (await listContinuationRecords({ ownerSessionKey: sessionKey, kinds: ["work"] })).find(
          (saved) => saved.stateJson.includes(JSON.stringify(reason)),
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
        const saved = (await record(reason))!;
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

      it.for(["still the owner", "no longer the owner"] as const)(
        "decides a Discord command owner's wake afresh after a restart: %s",
        async (after) => {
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
          electInTurn = "finish the report";
          await getReplyFromConfig(host.buildContext({ ...message, channelIngress }), {}, owned);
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
            expect(prompts[1]).toContain("finish the report");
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
          await elect({
            operatorAuthority: {},
            assertCurrent: () => {},
            runWithRequester: (run) => run(),
            release: () => {},
          });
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
