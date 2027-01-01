import { setTimeout as sleep } from "node:timers/promises";
import {
  enqueueFollowupRun,
  scheduleFollowupDrain,
  type FollowupRun,
} from "../../auto-reply/reply/queue.js";
import { admitFollowupRunLifecycle } from "../../auto-reply/reply/queue/lifecycle.js";
import { bindIngressLifecycleToReplyOptions } from "../../channels/message/ingress-drain-lifecycle.js";
import { createChannelIngressDrain } from "../../channels/message/ingress-drain.js";
import { createChannelIngressQueue } from "../../channels/message/ingress-queue.js";
import { installGatewayDatabaseEngine } from "../../gateway/server-database-engine.js";

const KEY = "agent:main:discord:channel:room";
const settings = { mode: "followup", debounceMs: 0, cap: 50, dropPolicy: "old" } as const;
const {
  TEST_ACCOUNT: accountId = "",
  TEST_KILLER: killer = "",
  TEST_WAITERS: waiterIds = "",
  TEST_LOCAL_TURN: localTurnWaitsFor = "",
} = process.env;

await installGatewayDatabaseEngine();
const queue = createChannelIngressQueue<{ text: string }>({ channelId: "test", accountId });

async function untilWaiting(ids: string[]) {
  for (;;) {
    const claims = await queue.listClaims();
    if (ids.every((id) => claims.find((row) => row.id === id)?.recovery?.phase === "waiting")) {
      return;
    }
    await sleep(5);
  }
}

async function runTurn(run: FollowupRun) {
  const id = run.messageId ?? "";
  const claim = (await queue.listClaims()).find((row) => row.id === id);
  console.log(
    `ran=${JSON.stringify({ id, attempts: claim?.attempts, recovery: claim?.recovery })}`,
  );
  if (id === "local") {
    await untilWaiting([localTurnWaitsFor]);
  }
  if (id === killer) {
    if (!claim?.recovery?.needsIsolation) {
      await untilWaiting(waiterIds.split(",").filter(Boolean));
    }
    process.kill(process.pid, "SIGKILL");
    await sleep(60_000);
  }
  await admitFollowupRunLifecycle(run);
}

function enqueueTurn(
  messageId: string,
  turnAdoptionLifecycle?: FollowupRun["turnAdoptionLifecycle"],
) {
  const accepted = enqueueFollowupRun(
    KEY,
    {
      prompt: messageId,
      messageId,
      enqueuedAt: Date.now(),
      turnAdoptionLifecycle,
      abortSignal: turnAdoptionLifecycle?.abortSignal,
      run: {
        agentId: "main",
        agentDir: "/tmp",
        sessionId: "ingress-recovery",
        sessionKey: KEY,
        sessionFile: "/tmp/session.json",
        workspaceDir: "/tmp",
        config: {},
        provider: "openai",
        model: "gpt-test",
        timeoutMs: 10_000,
        blockReplyBreak: "text_end",
      },
    },
    settings,
    "none",
    runTurn,
  );
  if (!accepted) {
    throw new Error(`mailbox refused ${messageId}`);
  }
  scheduleFollowupDrain(KEY, runTurn);
}

const drain = createChannelIngressDrain({
  queue,
  deferredLaneOccupancy: "release",
  dispatchClaimedEvent: async (event, lifecycle) => {
    enqueueTurn(event.id, bindIngressLifecycleToReplyOptions(lifecycle).turnAdoptionLifecycle);
    return { kind: "deferred" };
  },
});
if (localTurnWaitsFor) {
  enqueueTurn("local");
}
for (;;) {
  await drain.drainOnce();
  const { pending, claims } = await queue.listUnsettled!();
  if (!pending.length && !claims.length) {
    process.exit(0);
  }
  await sleep(5);
}
