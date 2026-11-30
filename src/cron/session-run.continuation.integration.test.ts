import "../test-utils/prepare-compiled-subprocesses.js";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { withContinuationOpts } from "../agents/agent-tools.options.js";
import { admitModelTurn, completionConfig } from "../agents/bash-tools.lifecycle.test-support.js";
import { runEmbeddedAgent } from "../agents/embedded-agent.js";
import { createOpenClawContinuationTools } from "../agents/openclaw-tools.continuation.js";
import { listContinuationRecords } from "../auto-reply/continuation/custody/custody-store.js";
import { resetContinuationWorkDispatchForTests } from "../auto-reply/continuation/work-dispatch.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import { admitScheduledOccurrence } from "./execution-context-admission.js";
import { CronService } from "./service.js";
import { createNoopLogger } from "./service.test-harness.js";
import { abortActiveCronTaskRuns } from "./service/active-run-cancellation.js";
import type { CronServiceDeps } from "./service/state.js";
import { runCronSessionTurn } from "./session-run.js";

// mock-isolation: Model I/O is synthetic; Cron routing, reply admission, continuation election, durable custody and the successor turn all stay on their production paths.
vi.mock("../agents/embedded-agent-runner/run.js", () => ({
  runEmbeddedAgent: vi.fn(),
}));
const runEmbeddedAgentMock = vi.mocked(runEmbeddedAgent);

await Promise.all([
  import("../auto-reply/dispatch.js"),
  import("../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

const scope = { agentId: "main", sessionKey: "agent:main:discord:channel:heartbeat-room" };

it("runs continue_work elected by a room-session heartbeat in the same session", async ({
  signal,
}) => {
  await withOpenClawTestState(
    { label: "cron-session-continuation", env: { OPENCLAW_TEST_FAST: "0" } },
    async (state) => {
      const config = completionConfig(state.workspaceDir);
      config.agents!.defaults!.continuation = { enabled: true };
      setRuntimeConfigSnapshot(config);
      await state.writeConfig(config);
      openOpenClawStateDatabase();
      await replaceSessionEntry(scope, {
        sessionId: "heartbeat-room-session",
        lifecycleRevision: "original",
        permissionMode: "full",
        updatedAt: Date.now(),
      });

      const storePath = state.statePath("cron", "jobs.json");
      const deps: Omit<CronServiceDeps, "scheduler"> = {
        storePath,
        cronEnabled: true,
        // Upstream #205297: a scheduled run starts only on its admitted occurrence.
        admitScheduledOccurrence: ({ job }) =>
          admitScheduledOccurrence({ cfg: config, job, agentId: scope.agentId, trigger: "cron" }),
        defaultAgentId: scope.agentId,
        log: createNoopLogger(),
        resolveSessionEventTarget: () => scope,
        runSessionEvent: (params) =>
          runCronSessionTurn({
            ...params,
            ...scope,
            cfg: config,
          }),
        enqueueSystemEvent: () => {
          throw new Error("Room-session heartbeat must use the session controller");
        },
        runIsolatedAgentJob: async () => {
          throw new Error("Room-session heartbeat must not use an isolated session");
        },
      };
      const cron = new CronService({ ...deps, scheduler: createTestGatewayScheduler() });
      const turns: Array<{ prompt: string; sessionKey?: string }> = [];
      const successorStarted = Promise.withResolvers<void>();
      let scheduledResult: unknown;

      runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
        await admitModelTurn(params);
        turns.push({ prompt: params.prompt, sessionKey: params.sessionKey });
        if (turns.length === 1) {
          const tool = expectDefined(
            createOpenClawContinuationTools(
              withContinuationOpts(
                {
                  trigger: params.trigger,
                  jobId: params.jobId,
                  continueWorkOpts: params.continueWorkOpts,
                  requestCompactionOpts: params.requestCompactionOpts,
                },
                {
                  config,
                  agentSessionKey: params.sessionKey,
                  sessionId: params.sessionId,
                  runId: params.runId,
                },
              ),
            ).find((candidate) => candidate.name === "continue_work"),
            "room-session heartbeat continue_work tool",
          );
          scheduledResult = (
            await tool.execute("heartbeat-continue", {
              reason: "verify the heartbeat successor turn",
              delaySeconds: 0,
            })
          ).details;
        } else {
          successorStarted.resolve();
        }
        return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
      });

      let running: ReturnType<CronService["run"]> | undefined;
      try {
        await cron.start();
        const job = await cron.add(
          makeCronJob({
            name: "heartbeat-main",
            sessionTarget: `session:${scope.sessionKey}`,
            wakeMode: "now",
            payload: {
              kind: "agentTurn",
              message: "Choose one bounded heartbeat continuation.",
              toolsAllow: ["continue_work"],
            },
          }),
        );
        running = cron.run(job.id, "force");
        await expect(withinTest(running, signal)).resolves.toMatchObject({ ok: true, ran: true });
        expect(scheduledResult).toMatchObject({ status: "scheduled", delaySeconds: 0 });
        await withinTest(successorStarted.promise, signal);

        expect(turns).toHaveLength(2);
        expect(turns.map((turn) => turn.sessionKey)).toEqual([scope.sessionKey, scope.sessionKey]);
        expect(turns[1]?.prompt).toContain("verify the heartbeat successor turn");
        await vi.waitFor(async () => {
          expect(
            await listContinuationRecords({
              ownerSessionKey: scope.sessionKey,
              kinds: ["work"],
            }),
          ).toEqual([
            expect.objectContaining({
              status: "succeeded",
              phase: "Same-session continuation turn granted",
            }),
          ]);
        });
      } finally {
        abortActiveCronTaskRuns();
        cron.stop();
        await Promise.allSettled([running, cron.waitForIdle()]);
        resetContinuationWorkDispatchForTests();
        await drainGlobalSingletonLifecycleState("restart");
      }
    },
  );
});
