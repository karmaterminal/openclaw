// What a delegate was accepted under, over a Gateway restart: on a person's authority it is refused,
// under the agent's own policy it starts once, and a record that cannot say is held. Databases,
// workers, main-thread guard, custody boot, reply admission and the notice queue are real; the model
// and the child are scripted. The SQLite pair runs the same scenarios.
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
} from "../../auto-reply/continuation/delegate-store.js";
import { resetContinueDelegateTurnAdmissionForTests } from "../../auto-reply/continuation/delegate-turn-admission.js";
import { UNMARKED_DELEGATE_HELD_TAG } from "../../auto-reply/continuation/delegate-unmarked-hold.js";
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
import { loadSessionEntry, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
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
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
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
        sessionKey = `agent:main:delegate-authority-${++sequence}`;
        await replaceSessionEntry(
          { agentId: "main", sessionKey },
          {
            sessionId: `delegate-authority-${sequence}`,
            lifecycleRevision: "original",
            updatedAt: Date.now(),
            delivery: normalizeSessionDeliveryState({
              context: { channel: "discord", to: "channel:100", accountId: "team" },
            }),
          },
        );
        await startGateway();
      });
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
      const dispatchDue = () => recoverPendingContinuationDelegates();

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
