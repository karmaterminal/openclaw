// What a wake's turn has committed when its Gateway dies, and what the next Gateway does with it.
// Databases, workers, main-thread guard, wake handoff, reply admission and the ledger are real;
// only the model is scripted. The SQLite pair runs the same scenarios.
import "../../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs";
import path from "node:path";
import { threadId } from "node:worker_threads";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { wrapToolWithBeforeToolCallHook } from "../../agents/agent-tools.before-tool-call.wrapper.js";
import {
  admitModelTurn,
  completionConfig,
} from "../../agents/bash-tools.lifecycle.test-support.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { appendSessionTranscriptNote } from "../../agents/sessions/session-manager-write-admission.js";
import {
  resetContinuationWakesForTest,
  settleContinuationWakesForTest,
} from "../../auto-reply/continuation/continuation-wake.js";
import { runContinuationCustodyBoot } from "../../auto-reply/continuation/custody-boot.js";
import { enqueueContinuationReturnDeliveries } from "../../auto-reply/continuation/targeting.js";
import { captureRuntimeConfigAsyncReader } from "../../config/io.runtime.js";
import {
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { readSessionEntryInWorker } from "../../config/sessions/session-entry-read-writable.js";
import { readSessionHistoryPageInWorker } from "../../config/sessions/session-history-worker-runtime.js";
import { publishSystemEventStoreConfig } from "../../config/sessions/session-store-path.js";
import { createLiveGatewayHolder } from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { deliverQueuedSessionDeliveryCore } from "../../gateway/server-restart-sentinel-delivery.js";
import { persistGatewaySessionLifecycleEvent } from "../../gateway/session-lifecycle-state.js";
import { resolveStartupRestartMarker } from "../../gateway/session-restart-resume-discovery.js";
import { prepareBundledDiscoveryMode } from "../../plugins/bundled-discovery-state.js";
import { setGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-snapshot.js";
import { createEmptyPluginMetadataSnapshot } from "../../plugins/plugin-metadata-empty.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { markUserTurnInputDispatched } from "../../sessions/user-turn-transcript-input-run.js";
import {
  continuationLedgerNeedsWorker,
  reelectInterruptedObligationInWorker,
} from "../../state/continuation-ledger-store.js";
import { adoptWakeDeliveriesInAgentDatabase } from "../../state/continuation-lineage-adoption.js";
import { hasContinuationRouteBlock } from "../../state/continuation-route-block.js";
import { beginContinuationBootFenceGate } from "../../state/continuation-settlement-boot.js";
import {
  getActiveContinuationTurnContext,
  runWithContinuationTurnContext,
  type ContinuationTurnExecutionContext,
} from "../../state/continuation-turn-context-store.js";
import {
  promoteActiveContinuationTurn,
  runAdoptedContinuationTurn,
  runWithAdoptedContinuationTurnContext,
  settleActiveContinuationTurn,
} from "../../state/continuation-turn-context.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { resetAgentRunRegistryForTest } from "../agent-run-registry.js";
import { loadPendingSessionDeliveries } from "../session-delivery-queue-storage.js";
import { resetSystemEventsForTest } from "../system-events.js";
import * as databaseAdmission from "./admission-scope.js";
import {
  mixedAgentConnection,
  mixedAgentPairs,
  useMixedAgentPair,
} from "./mixed-agent.conformance.test-support.js";

/** Answers the database does not give, in order: before its write, or after it. */
const lost = vi.hoisted(() => ({
  read: 0,
  adopt: 0,
  ack: 0,
  onAck: undefined as (() => void) | undefined,
  promote: [] as Array<"before" | "after">,
}));
const SETTLED = { timeout: 8_000, interval: 50 };
const NO_ANSWER = "the database does not answer";
const readTurn = <T>(read: () => T): T => {
  if (lost.read > 0) {
    lost.read -= 1;
    throw new Error(NO_ANSWER);
  }
  return read();
};
// mock-isolation: Only the acknowledgement of a taken row fails; the queue stays real.
vi.mock("../session-delivery-queue-storage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../session-delivery-queue-storage.js")>();
  return {
    ...actual,
    ackSessionDelivery: async (...args: Parameters<typeof actual.ackSessionDelivery>) => {
      if (lost.ack > 0) {
        lost.ack -= 1;
        lost.onAck?.();
        throw new Error(NO_ANSWER);
      }
      await actual.ackSessionDelivery(...args);
    },
  };
});
// mock-isolation: The two answers a turn waits for before its model runs; the writes stay real.
vi.mock("../../state/continuation-ledger-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/continuation-ledger-store.js")>();
  return {
    ...actual,
    readContinuationTurn: async (...args: Parameters<typeof actual.readContinuationTurn>) =>
      await readTurn(() => actual.readContinuationTurn(...args)),
    promoteContinuationTurnInWorker: async (
      ...args: Parameters<typeof actual.promoteContinuationTurnInWorker>
    ) => {
      const when = lost.promote.shift();
      const promoted =
        when === "before" ? 0 : await actual.promoteContinuationTurnInWorker(...args);
      if (when) {
        throw new Error(NO_ANSWER);
      }
      return promoted;
    },
  };
});
vi.mock("../../state/openclaw-agent-write-admission.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../state/openclaw-agent-write-admission.js")>();
  return {
    ...actual,
    runOpenClawAgentWorkerWrite: async <T>(
      options: Parameters<typeof actual.runOpenClawAgentWorkerWrite>[0],
      run: () => Promise<T>,
    ) => {
      const answer = await actual.runOpenClawAgentWorkerWrite(options, run);
      if (lost.adopt > 0 && JSON.stringify(answer)?.includes('"adopted_turn_run_id"')) {
        lost.adopt -= 1;
        throw new Error(NO_ANSWER);
      }
      return answer;
    },
  };
});
vi.mock("../../state/continuation-turn-read.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/continuation-turn-read.js")>();
  return {
    readAdoptedContinuationTurn: (...args: Parameters<typeof actual.readAdoptedContinuationTurn>) =>
      readTurn(() => actual.readAdoptedContinuationTurn(...args)),
  };
});
vi.mock("../../state/continuation-settlement-boot.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../state/continuation-settlement-boot.js")>();
  return {
    ...actual,
    promoteAdoptedTurnStagedInputsToUncertain: (
      ...args: Parameters<typeof actual.promoteAdoptedTurnStagedInputsToUncertain>
    ) => {
      const when = lost.promote.shift();
      const promoted =
        when === "before" ? 0 : actual.promoteAdoptedTurnStagedInputsToUncertain(...args);
      if (when) {
        throw new Error(NO_ANSWER);
      }
      return promoted;
    },
  };
});

// mock-isolation: Synthetic model decisions; admission, queue, handoff and the ledger stay real.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const runEmbeddedAgentMock = vi.mocked(runEmbeddedAgent);

const assertAllowed = databaseAdmission.assertEngineStoreExecutionAllowed;
expect(threadId).toBe(0);
databaseAdmission.installDatabaseProcessRole("gateway");

await Promise.all([
  import("../../auto-reply/dispatch.js"),
  import("../../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

describe.skipIf(!mixedAgentConnection)("a wake's turn on each engine", () => {
  for (const { stateEngine, agentEngine } of mixedAgentPairs) {
    describe(`${stateEngine} state, ${agentEngine} agent`, () => {
      const pair = useMixedAgentPair(stateEngine, agentEngine);
      const refusedOpens: string[] = [];
      let sequence = 0;
      let sessionKey = "";
      let runId = "";
      /** The scripted turn itself, without the reply handling around it. */
      let turn: ContinuationTurnExecutionContext | undefined;
      let modelTurn: Promise<unknown> | undefined;
      /** Ends the scripted turns that still wait. */
      const openTurns: Array<() => void> = [];
      /** The side effects that really happened. */
      const effects: string[] = [];

      beforeAll(async () => {
        const configPath = process.env.OPENCLAW_CONFIG_PATH!;
        const config = completionConfig(path.join(pair.root, "workspace"));
        fs.writeFileSync(
          configPath,
          JSON.stringify({
            ...JSON.parse(fs.readFileSync(configPath, "utf8")),
            ...config,
            agents: {
              ...config.agents,
              defaults: { ...config.agents?.defaults, continuation: { enabled: true } },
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
        const config = await captureRuntimeConfigAsyncReader()();
        // A Gateway publishes both once, at boot; the reset below drops them between tests.
        (await prepareBundledDiscoveryMode())();
        setGatewayPluginMetadataSnapshot(createEmptyPluginMetadataSnapshot(), { config });
        publishSystemEventStoreConfig(config);
        setRuntimeConfigSnapshot(config);
        sessionKey = `agent:main:wake-${++sequence}`;
        await replaceSessionEntry(
          { agentId: "main", sessionKey },
          {
            sessionId: `wake-${sequence}`,
            lifecycleRevision: "original",
            permissionMode: "full",
            updatedAt: Date.now(),
          },
        );
        await boot();
      });
      afterEach(() => {
        // A failed test must not leave its turn running into the next one.
        openTurns.splice(0).forEach((end) => end());
        restart();
        resetPluginRuntimeStateForTest();
        runEmbeddedAgentMock.mockReset();
        vi.restoreAllMocks();
        effects.length = 0;
        lost.read = 0;
        lost.adopt = 0;
        lost.ack = 0;
        lost.onAck = undefined;
        lost.promote = [];
        refusedOpens.length = 0;
        runId = "";
      });

      function restart() {
        resetContinuationWakesForTest();
        resetSystemEventsForTest();
        resetGatewayWorkAdmission();
      }
      const boot = (fence = { committed: false }) =>
        runContinuationCustodyBoot({
          armedAt: Date.now(),
          fence,
          resolveGatewayContext: createLiveGatewayHolder(),
          whenSubagentRegistryActivated: async () => {},
        });
      const observe = <T>(read: () => T) => databaseAdmission.withEngineStoreAdmission(read);
      const agentRows = (sql: string, ...values: string[]) =>
        observe(() =>
          openOpenClawAgentDatabase({ agentId: "main" })
            .db.prepare(sql)
            .all(...values),
        );
      const adoption = () =>
        agentRows(
          "SELECT adopted_turn_run_id, dispatch_state FROM agent_delivery_adoptions WHERE session_key = ?",
          sessionKey,
        );
      const interruptions = () =>
        agentRows(
          "SELECT entry_id FROM agent_interrupted_obligations WHERE session_key = ?",
          sessionKey,
        );
      /** Inputs the session accepted that have not reached its history. */
      const unreadInputs = () =>
        agentRows(
          "SELECT message_json FROM session_pending_inputs WHERE session_key = ? AND state = 'queued'",
          sessionKey,
        ).map((row) => {
          // SAFETY: The statement above selects this text column.
          const { message_json } = row as { message_json: string };
          return JSON.parse(message_json)["__openclaw"].inputDeliveries;
        });
      const endInputs = (state: "queued" | "cancelled", cause: string | null) =>
        observe(() =>
          openOpenClawAgentDatabase({ agentId: "main" })
            .db.prepare(
              "UPDATE session_pending_inputs SET state = ?, end_cause = ? WHERE session_key = ?",
            )
            .run(state, cause, sessionKey),
        );
      const receipts = (id: string) =>
        observe(() =>
          openOpenClawStateDatabase()
            .db.prepare("SELECT entry_id FROM delivery_adoption_receipts WHERE entry_id = ?")
            .all(id),
        );
      const pending = async () =>
        (await loadPendingSessionDeliveries(captureOpenClawStateWorkerContext())).filter(
          (entry) => entry.sessionKey === sessionKey,
        );
      const send = (id: string) =>
        wrapToolWithBeforeToolCallHook(
          {
            name: "send_report",
            label: "send_report",
            description: "Sends the report",
            parameters: {},
            execute: async () => {
              effects.push(id);
              return { content: [{ type: "text", text: "sent" }], details: {} };
            },
          },
          { agentId: "main", sessionKey, runId },
        ).execute(id, { report: id });

      /** Runs the woken turn as the runner does, with `model` in place of the model. */
      function scriptTurn(steps: {
        promote: boolean;
        persist?: false;
        model: () => Promise<unknown>;
      }) {
        runEmbeddedAgentMock.mockImplementation(async (params: RunEmbeddedAgentParams) => {
          runId = params.runId;
          if (steps.persist !== false) {
            await admitModelTurn(params);
          }
          const run = runWithAdoptedContinuationTurnContext(
            { agentId: "main", sessionKey, turnRunId: params.runId },
            async () => {
              const adopted = expectDefined(getActiveContinuationTurnContext(), "adopted turn");
              turn = adopted;
              if (steps.promote) {
                await promoteActiveContinuationTurn(adopted);
                if (steps.persist !== false) {
                  params.userTurnTranscriptRecorder?.markSentToProvider?.();
                  markUserTurnInputDispatched(params.userTurnTranscriptRecorder);
                }
              }
              await steps.model();
              await settleActiveContinuationTurn(adopted, { runTerminal: true });
              return {
                payloads: [],
                meta: { durationMs: 1, terminalReply: { disposition: "silent" as const } },
              };
            },
          );
          modelTurn = Promise.resolve(run);
          return await run;
        });
      }

      /** The runner's own turn: read what it adopted, record the dispatch, run, settle. */
      function runTurns(model: () => Promise<unknown>) {
        runEmbeddedAgentMock.mockImplementation(async (params: RunEmbeddedAgentParams) => {
          runId = params.runId;
          await admitModelTurn(params);
          return await runAdoptedContinuationTurn(
            { agentId: "main", sessionKey, turnRunId: params.runId },
            async () => {
              params.userTurnTranscriptRecorder?.markSentToProvider?.();
              markUserTurnInputDispatched(params.userTurnTranscriptRecorder);
              await model();
              return {
                payloads: [],
                meta: { durationMs: 1, terminalReply: { disposition: "silent" as const } },
              };
            },
            () => ({ runTerminal: true }),
          );
        });
      }

      /** What the delivery runtime does with the session's waiting rows. */
      async function deliverPending() {
        for (const entry of await pending()) {
          await expect(
            deliverQueuedSessionDeliveryCore({
              deps: {},
              entry,
              queueContext: captureOpenClawStateWorkerContext(),
            }),
          ).rejects.toThrow("awaiting durable prompt adoption");
        }
        await settleContinuationWakesForTest();
      }

      const holdsOtherTurns = () =>
        observe(() =>
          hasContinuationRouteBlock(openOpenClawAgentDatabase({ agentId: "main" }).db, {
            agentId: "main",
            sessionKey,
          }),
        );

      async function wake(text: string): Promise<string> {
        const { deliveryIds } = await enqueueContinuationReturnDeliveries({
          targetSessionKeys: [sessionKey],
          text,
          idempotencyKeyBase: `continuation-return:${sessionKey}`,
          wakeRecipients: true,
          childRunId: `child-${sequence}`,
          recipientAgentIds: new Map([[sessionKey, "main"]]),
          ownerAgentId: "main",
        });
        return expectDefined(deliveryIds[0], "durable return row");
      }

      it("records the wake's owner, runs its effect once and settles it", async () => {
        scriptTurn({ promote: true, model: () => send("weekly") });
        const id = await wake("the report is ready");
        await settleContinuationWakesForTest();
        expect(effects).toEqual(["weekly"]);
        expect(adoption()).toEqual([
          { adopted_turn_run_id: runId, dispatch_state: "sent_completed" },
        ]);
        expect(receipts(id)).toHaveLength(1);
        expect(await pending()).toEqual([]);
        restart();
        await boot();
        expect(await pending()).toEqual([]);
        expect(interruptions()).toEqual([]);
        expect(refusedOpens).toEqual([]);
      });

      it("hands the wake on once when the Gateway died before the model saw it", async () => {
        let end: (() => void) | undefined;
        const reached = new Promise<void>((resolve) => {
          scriptTurn({
            promote: false,
            model: () => {
              resolve();
              return new Promise<void>((_resolve, reject) => {
                end = () => reject(new Error("the old Gateway is gone"));
                openTurns.push(end);
              });
            },
          });
        });
        const id = await wake("the report is ready");
        const oldWake = settleContinuationWakesForTest();
        await reached;
        expect(adoption()).toEqual([{ adopted_turn_run_id: runId, dispatch_state: "not_sent" }]);
        restart();
        await boot();
        restart();
        await boot();
        expect(await pending()).toMatchObject([
          { idempotencyKey: `carry:${id}`, text: "the report is ready" },
        ]);
        expect(interruptions()).toEqual([]);
        // This process outlives the crash it plays, so let the old turn go before the next test.
        end?.();
        await oldWake;
        expect(effects).toEqual([]);
        expect(refusedOpens).toEqual([]);
      });

      it("runs a carried wake as the return it carries, and never again", async () => {
        runTurns(() => send("weekly"));
        lost.read = 1;
        const id = await wake("the report is ready");
        await settleContinuationWakesForTest();
        restart();
        await boot();
        await deliverPending();
        expect(effects).toEqual(["weekly"]);
        expect(adoption()).toMatchObject([{ dispatch_state: "sent_completed" }]);
        expect(receipts(id)).toHaveLength(1);
        expect(holdsOtherTurns()).toBe(false);
        restart();
        await boot();
        expect(await pending()).toEqual([]);
        expect(refusedOpens).toEqual([]);
      });

      it.each([
        ["what it adopted cannot be read", { read: 1, promote: [] }],
        ["its dispatch cannot be recorded", { read: 0, promote: ["before" as const] }],
        ["the record of its dispatch gives no answer", { read: 0, promote: ["after" as const] }],
        ["it fails twice", { read: 0, promote: ["before" as const, "after" as const] }],
      ])("gives the wake back when %s", async (_when, answers) => {
        runTurns(() => send("weekly"));
        lost.read = answers.read;
        lost.promote = [...answers.promote];
        const id = await wake("the report is ready");
        await settleContinuationWakesForTest();
        expect(effects).toEqual([]);
        // The same Gateway delivers it again; the session is not left waiting for a restart.
        const handedOut = new Set([id]);
        for (let failures = answers.read + answers.promote.length; failures > 0; failures -= 1) {
          await vi.waitFor(async () => {
            const [row, ...others] = await pending();
            expect(row).toMatchObject({ text: "the report is ready" });
            expect(handedOut).not.toContain(row?.id);
            expect(others).toEqual([]);
          }, SETTLED);
          for (const row of await pending()) {
            handedOut.add(row.id);
          }
          // A second attempt of the same run would show the model what comes again.
          await expect(
            runAdoptedContinuationTurn(
              { agentId: "main", sessionKey, turnRunId: runId },
              () => send("again"),
              () => ({ runTerminal: true }),
            ),
          ).rejects.toThrow("cannot run again");
          await deliverPending();
        }
        await vi.waitFor(() => expect(effects).toEqual(["weekly"]), SETTLED);
        expect(interruptions()).toEqual([]);
        expect(await pending()).toEqual([]);
        await vi.waitFor(
          () => expect(adoption()).toMatchObject([{ dispatch_state: "sent_completed" }]),
          SETTLED,
        );
        expect(holdsOtherTurns()).toBe(false);
        expect(refusedOpens).toEqual([]);
      });

      it("runs a wake once when only the shared copy of its adoption fails", async () => {
        const rename = (from: string, to: string) =>
          observe(() => openOpenClawStateDatabase().db.exec(`ALTER TABLE ${from} RENAME TO ${to}`));
        runTurns(() => send("weekly"));
        rename("delivery_adoption_receipts", "away_receipts");
        try {
          const id = await wake("the report is ready");
          await settleContinuationWakesForTest();
          expect(effects).toEqual(["weekly"]);
          expect(adoption()).toMatchObject([{ dispatch_state: "sent_completed" }]);
          expect(await pending(), id).toEqual([]);
        } finally {
          rename("away_receipts", "delivery_adoption_receipts");
        }
        expect(refusedOpens).toEqual([]);
      });

      // Only a worker can commit and lose the answer.
      const throughWorker = stateEngine === "postgres" || agentEngine === "postgres";
      it.runIf(throughWorker)(
        "runs a wake once when the answer to its adoption is lost",
        async () => {
          runTurns(() => send("weekly"));
          lost.adopt = 1;
          await wake("the report is ready");
          await settleContinuationWakesForTest();
          expect(lost.adopt).toBe(0);
          expect(effects).toEqual(["weekly"]);
          expect(await pending()).toEqual([]);
          expect(refusedOpens).toEqual([]);
        },
      );

      it("settles a row its turn could not settle, without a second turn", async () => {
        runTurns(() => send("weekly"));
        lost.ack = 1;
        await wake("the report is ready");
        await settleContinuationWakesForTest();
        expect(effects).toEqual(["weekly"]);
        const [row] = await pending();
        // The queue hands the row out again because its acknowledgement never arrived.
        await expect(
          deliverQueuedSessionDeliveryCore({
            deps: {},
            entry: expectDefined(row, "queued return"),
            queueContext: captureOpenClawStateWorkerContext(),
          }),
        ).resolves.toBeUndefined();
        await settleContinuationWakesForTest();
        expect(effects).toEqual(["weekly"]);
        expect(refusedOpens).toEqual([]);
      });

      it("brings a return back once when the Gateway died before its row was settled", async () => {
        let end: (() => void) | undefined;
        const reached = new Promise<void>((resolve) => {
          scriptTurn({
            promote: false,
            model: () => {
              resolve();
              return new Promise<void>((_resolve, reject) => {
                end = () => reject(new Error("the old Gateway is gone"));
                openTurns.push(end);
              });
            },
          });
        });
        lost.ack = 1;
        const id = await wake("the report is ready");
        const oldWake = settleContinuationWakesForTest();
        await reached;
        restart();
        await boot();
        end?.();
        await oldWake;
        // The dead Gateway's own row is still there beside the one that carries the return back.
        expect(
          (await pending()).filter((row) => row.idempotencyKey === `carry:${id}`),
        ).toHaveLength(1);
        expect(await pending()).toHaveLength(2);
        runEmbeddedAgentMock.mockClear();
        runTurns(() => send("weekly"));
        const outcomes = await Promise.allSettled(
          (await pending()).map((entry) =>
            deliverQueuedSessionDeliveryCore({
              deps: {},
              entry,
              queueContext: captureOpenClawStateWorkerContext(),
            }),
          ),
        );
        await settleContinuationWakesForTest();
        expect(effects).toEqual(["weekly"]);
        const shown = runEmbeddedAgentMock.mock.calls.map(([params]) => params.prompt).join("\n");
        expect(shown.split("the report is ready")).toHaveLength(2);
        // One is settled by the queue; the other waits for the turn that takes it.
        expect(outcomes.map(({ status }) => status).toSorted()).toEqual(["fulfilled", "rejected"]);
        expect(adoption()).toMatchObject([{ dispatch_state: "sent_completed" }]);
        expect(refusedOpens).toEqual([]);
      });

      it.each([
        { ended: "finished", state: "sent_completed" },
        { ended: "was cut off", state: "interrupted_open" },
      ])(
        "shows a return once when its turn $ended and the Gateway died before its row was settled",
        async ({ state }) => {
          let end: (() => void) | undefined;
          const reached = new Promise<void>((resolve) => {
            runTurns(async () => {
              await send("weekly");
              if (state === "interrupted_open") {
                const cutOff = new Promise<void>((_resolve, reject) => {
                  end = () => reject(new Error("the old Gateway is gone"));
                  openTurns.push(end);
                });
                resolve();
                await cutOff;
              }
              resolve();
            });
          });
          const readEntry = async () =>
            expectDefined(await readSessionEntryInWorker({ agentId: "main", sessionKey }), "entry");
          const savedReturns = async () => {
            const entry = await readEntry();
            const messages = await readSessionHistoryPageInWorker({
              kind: "recent",
              params: {
                target: {
                  agentId: "main",
                  sessionEntry: entry,
                  sessionId: entry.sessionId,
                  sessionKey,
                  storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
                },
                maxMessages: 50,
                maxLines: 1_000,
              },
            });
            return JSON.stringify(messages).split("the report is ready").length - 1;
          };
          lost.ack = 1;
          let heldAtAdoption: unknown[] = [];
          lost.onAck = () => {
            heldAtAdoption = unreadInputs();
          };
          const id = await wake("the report is ready");
          const oldWake = settleContinuationWakesForTest();
          await reached;
          if (!end) {
            await oldWake;
          }
          // The session itself holds the return from before the turn owns it: as its waiting input,
          // then in its history.
          expect(heldAtAdoption).toEqual([[expect.objectContaining({ deliveryId: id })]]);
          expect(unreadInputs()).toEqual([]);
          expect(await savedReturns()).toBe(1);
          if (end) {
            // What the Gateway saves when it hears the run start.
            const ts = Date.now();
            await persistGatewaySessionLifecycleEvent({
              agentId: "main",
              sessionKey,
              event: { runId, ts, data: { phase: "start", startedAt: ts } },
            });
          }
          const atDeath = await readEntry();
          restart();
          resetAgentRunRegistryForTest();
          await boot();
          if (end) {
            // The start takes the session's cut-off run up again, on that history.
            expect(
              resolveStartupRestartMarker(atDeath, true, {
                parked: undefined,
                skip: undefined,
                windows: [{ startedAt: 0, endedAt: Date.now() + 1 }],
              }).marker,
            ).toMatchObject({ sourceRunId: runId });
          }
          end?.();
          await oldWake;
          expect(adoption()).toMatchObject([{ dispatch_state: state }]);
          expect(interruptions()).toHaveLength(end ? 1 : 0);

          runEmbeddedAgentMock.mockClear();
          runTurns(() => send("again"));
          const [row, ...others] = await pending();
          expect(others).toEqual([]);
          const answer = await deliverQueuedSessionDeliveryCore({
            deps: {},
            entry: expectDefined(row, "queued return"),
            queueContext: captureOpenClawStateWorkerContext(),
          }).then(
            () => "settled",
            (error: unknown) => String(error),
          );
          await settleContinuationWakesForTest();
          expect(runEmbeddedAgentMock.mock.calls.map(([params]) => params.prompt)).toEqual([]);
          expect(answer).toBe("settled");
          expect(effects).toEqual(["weekly"]);
          expect(await savedReturns()).toBe(1);
          expect(refusedOpens).toEqual([]);
        },
      );

      it.each([
        { row: "settled", input: "queued" },
        { row: "waiting", input: "queued" },
        { row: "settled", input: "restart-unrecoverable" },
        { row: "settled", input: "user-stop" },
      ])(
        "brings a return back once when the Gateway died before the dispatched turn reached its session, its row $row and its input $input",
        async ({ row, input }) => {
          const reached = new Promise<void>((resolve) => {
            scriptTurn({
              promote: true,
              persist: false,
              model: () => {
                resolve();
                return new Promise<void>((_resolve, reject) => {
                  openTurns.push(() => reject(new Error("the old Gateway is gone")));
                });
              },
            });
          });
          lost.ack = row === "waiting" ? 1 : 0;
          const id = await wake("the report is ready");
          const oldWake = settleContinuationWakesForTest();
          await reached;
          expect(adoption()).toMatchObject([{ dispatch_state: "uncertain" }]);
          expect(unreadInputs()).toEqual([[expect.objectContaining({ deliveryId: id })]]);
          restart();
          if (input !== "queued") {
            endInputs("cancelled", input);
          }
          await boot();
          if (input === "user-stop") {
            expect(adoption()).toMatchObject([{ dispatch_state: "interrupted_open" }]);
            expect(await pending()).toEqual([]);
            openTurns.splice(0).forEach((stop) => stop());
            await oldWake;
            return;
          }
          expect(adoption()).toMatchObject([{ dispatch_state: "not_sent" }]);
          expect(interruptions()).toEqual([]);
          openTurns.splice(0).forEach((stop) => stop());
          await oldWake;
          // A dead process cancels nothing: its input is still there.
          endInputs("queued", null);
          expect(unreadInputs()).toHaveLength(1);
          expect((await pending()).map(({ idempotencyKey }) => idempotencyKey)).toContain(
            `carry:${id}`,
          );
          runEmbeddedAgentMock.mockClear();
          const shownAgain = new Promise<void>((resolve) => {
            runTurns(async () => {
              resolve();
              await new Promise<void>((_resolve, reject) => {
                openTurns.push(() => reject(new Error("the second Gateway is gone")));
              });
            });
          });
          await Promise.allSettled(
            (await pending()).map((entry) =>
              deliverQueuedSessionDeliveryCore({
                deps: {},
                entry,
                queueContext: captureOpenClawStateWorkerContext(),
              }),
            ),
          );
          const secondWake = settleContinuationWakesForTest();
          await shownAgain;
          const shown = runEmbeddedAgentMock.mock.calls.map(([params]) => params.prompt).join("\n");
          expect(shown.split("the report is ready")).toHaveLength(2);
          // This turn's input did reach the history; the first turn's still waits beside it.
          expect(unreadInputs()).toHaveLength(1);
          restart();
          await boot();
          openTurns.splice(0).forEach((stop) => stop());
          await secondWake;
          expect(adoption()).toMatchObject([{ dispatch_state: "interrupted_open" }]);
          expect((await pending()).map(({ idempotencyKey }) => idempotencyKey)).not.toContain(
            `carry:${id}:${runId}`,
          );
          expect(refusedOpens).toEqual([]);
        },
      );

      it("adopts a return for no second turn once a turn was shown it", async () => {
        runTurns(() => send("weekly"));
        const id = await wake("the report is ready");
        await settleContinuationWakesForTest();
        const adopted = observe(() => {
          const { db } = openOpenClawAgentDatabase({ agentId: "main" });
          const ids: string[] = [];
          adoptWakeDeliveriesInAgentDatabase(
            db,
            {
              agentId: "main",
              sessionKey,
              sessionId: `wake-${sequence}`,
              lifecycleRevision: "original",
              turnRunId: "second-turn",
              bootEpoch: 1,
              ownerHead: undefined,
              deliveries: [
                {
                  entryId: id,
                  text: "the report is ready",
                  recoveryPrincipalId: null,
                  recipientEpoch: null,
                },
              ],
              now: Date.now(),
            },
            (_entryId, deliveryId) => ids.push(deliveryId),
          );
          return ids;
        });
        expect(adopted).toEqual([]);
        expect(adoption()).toEqual([
          { adopted_turn_run_id: runId, dispatch_state: "sent_completed" },
        ]);
      });

      it("starts no wake's turn before the Gateway's start has fenced the last one's", async () => {
        let resume: (() => void) | undefined;
        const started = vi.fn();
        runTurns(async () => {
          started();
          await new Promise<void>((resolve) => {
            resume = resolve;
          });
          await send("weekly");
        });
        restart();
        beginContinuationBootFenceGate();
        await wake("the report is ready");
        const handedOff = settleContinuationWakesForTest();
        await new Promise((resolve) => {
          setTimeout(resolve, 1_500);
        });
        const startedBeforeTheFence = started.mock.calls.length;
        const fence = { committed: false };
        await boot(fence);
        await vi.waitFor(() => expect(started).toHaveBeenCalledOnce(), { timeout: 20_000 });
        // A second attempt of the same start must not take the return away from the turn it woke.
        await boot(fence);
        resume?.();
        await handedOff;
        expect(effects).toEqual(["weekly"]);
        expect(startedBeforeTheFence).toBe(0);
        expect(adoption()).toMatchObject([{ dispatch_state: "sent_completed" }]);
        expect(refusedOpens).toEqual([]);
      });

      it("never repeats a turn the model saw, and stops what is left of it", async () => {
        let late: (() => void) | undefined;
        const reached = new Promise<void>((resolve) => {
          scriptTurn({
            promote: true,
            model: async () => {
              await send("first");
              await new Promise<void>((resume) => {
                late = resume;
                resolve();
              });
              await send("second");
            },
          });
        });
        const id = await wake("the report is ready");
        const oldWake = settleContinuationWakesForTest();
        await reached;
        restart();
        await boot();
        expect(await pending()).toEqual([]);
        expect(interruptions()).toHaveLength(1);
        expect(adoption()).toMatchObject([{ dispatch_state: "interrupted_open" }]);

        late?.();
        await expect(modelTurn).rejects.toThrow("turn_fenced");
        expect(effects).toEqual(["first"]);
        await expect(
          runWithContinuationTurnContext(expectDefined(turn, "adopted turn"), () =>
            appendSessionTranscriptNote(
              {
                agentId: "main",
                sessionKey,
                sessionId: `wake-${sequence}`,
                storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
              },
              {
                role: "user",
                content: [{ type: "text", text: "late" }],
                timestamp: Date.now(),
              },
            ),
          ),
        ).rejects.toThrow("turn_fenced");

        // The owner may still ask for it again: one replacement, however often they ask.
        if (continuationLedgerNeedsWorker()) {
          const auth = { callerPrincipalId: null, isOperatorAdmin: true };
          for (const status of ["re_elected", "already_re_elected"]) {
            await expect(
              reelectInterruptedObligationInWorker(
                { agentId: "main" },
                { entryId: id, auth, now: Date.now() },
              ),
            ).resolves.toMatchObject({ status });
          }
          expect(await pending()).toMatchObject([{ idempotencyKey: `reelect:${id}` }]);
        }
        await oldWake;
        expect(refusedOpens).toEqual([]);
      });
    });
  }
});
