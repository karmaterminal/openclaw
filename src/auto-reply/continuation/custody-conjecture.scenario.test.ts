/**
 * Conjecture tests for the post-TaskFlow continuation custody contract
 * (docs/design/continue-work-signal-v2.md §5.4 and §9.2.2).
 *
 * Every scenario drives public continuation boundaries: the continue_delegate,
 * continue_work and request_compaction tools, the response-token grammar, the
 * agent runner's post-turn scheduling seam, compaction release, session reset,
 * and the Gateway startup recovery passes. Outcomes are observed at owners
 * outside continuation custody: calls into the spawn owner, continuation turns
 * granted by the reply owner, durable session-delivery notices, and payload
 * bytes left on disk. Nothing here reads or writes TaskFlow rows or the future
 * `continuation_records` table, so the suite survives the custody re-home.
 *
 * A Gateway restart is a fresh module graph over the same state directory
 * (`vi.resetModules()` plus re-import): every process-local map, timer handle,
 * in-flight claim and drain coordinator is gone, and only durable state
 * carries over. Work abandoned by the "crashed" graph (a spawn that never
 * returns) stays suspended forever, exactly like a killed process.
 *
 * Where the RFC changed the TaskFlow-era behavior, the test name says which
 * section changed it; these were `it.fails` until the §5.4 custody store landed. Each
 * is paired with a test that pins the invariant both designs share, so a
 * changed-behavior test cannot pass because its scenario stopped reaching the
 * boundary.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// mock-isolation: These cases are about saved work and restarts, not about which stores allow
// continuation; the *.postgres.test.ts files cover that.
vi.mock("../../config/continuation-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/continuation-engine.js")>()),
  supportsContinuation: () => true,
}));
// The spawn owner is the boundary where "a child was started" is observable.
// mock-isolation: Spawn requests are recorded without starting real subagent runs.
vi.mock("../../agents/subagents/spawn/subagent-spawn.js", () => ({
  spawnSubagentDirect: (...args: unknown[]) => spawnSubagentDirectMock(...args),
}));
// The state-owner heartbeat checks renewal age with Date.now bound when it loads (a14127f681). Each
// simulated restart reloads it under this file's frozen fake clock while its worker beats on the
// real clock, so that age is meaningless here.
// mock-isolation: Keeps the real heartbeat worker, registration and verification; only the
// parent-side wall-clock age check is skipped.
vi.mock("../../infra/gateway-state-owner-heartbeat.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../infra/gateway-state-owner-heartbeat.js")>();
  return {
    ...actual,
    startGatewayStateOwnerHeartbeat: (
      ...args: Parameters<typeof actual.startGatewayStateOwnerHeartbeat>
    ) => ({ ...actual.startGatewayStateOwnerHeartbeat(...args), inspect: () => 60_000 }),
  };
});
// The reply owner is the boundary where "a continuation turn ran" is observable.
vi.mock("../reply/get-reply.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reply/get-reply.js")>()),
  getReplyFromConfig: (...args: unknown[]) => getReplyFromConfigMock(...args),
}));

import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import {
  acceptSpawn,
  crashInsideSpawn,
  electDelegate,
  getReplyFromConfigMock,
  harnessFault,
  harnessFaults,
  OWNER,
  releaseAndCrashInsideDrain,
  restartGateway,
  spawnedTasks,
  spawnSubagentDirectMock,
  START_MS,
  withGateway,
  type DelegateForm,
  type Gateway,
} from "./custody-conjecture.test-support.js";

function continuationWakeTurns(): string[] {
  return getReplyFromConfigMock.mock.calls
    .map(([ctx]) => (ctx as { Body?: string }).Body ?? "")
    .filter((body) => body.startsWith("[continuation:wake]"));
}

/**
 * The spawn request with per-record identity (record id, chain position, trace)
 * removed.
 */
function spawnProjection(call: unknown[] | undefined, stateDir?: string) {
  const [request, context] = (call ?? []) as [Record<string, unknown>, Record<string, unknown>];
  const { continuationChainState: _chain, traceparent: _trace, task, ...rest } = request;
  // Record identity (today `continuationDelegateFlowId`) is dropped by shape so
  // a renamed record-id field after the re-home is still ignored. The launch
  // key (§5.4.4) embeds that identity; only its attempt number is compared.
  const stable = Object.fromEntries(
    Object.entries(rest)
      .filter(([key]) => !/(flow|record)Id$/i.test(key))
      .map(([key, value]) => [
        key,
        key === "continuationChildRunId" && typeof value === "string"
          ? value.replace(/^continuation:.+:(\d+)$/, "continuation:<record>:$1")
          : value,
      ]),
  );
  const projected = {
    request: {
      ...stable,
      task: String(task).replace(/^\[continuation:chain-hop:\d+\] Delegated task \(turn \d+\//, ""),
    },
    requesterSessionKey: context.agentSessionKey,
  };
  if (!stateDir) {
    return projected;
  }
  const root = fs.realpathSync(stateDir);
  const storePath = resolveOpenClawAgentSqlitePath({
    agentId: "main",
    env: { OPENCLAW_STATE_DIR: root },
  });
  expect(projected.request).toMatchObject({
    continuationRecipientAuthorityBinding: {
      interruptionRequester: { noticeTarget: { storePath } },
    },
  });
  return JSON.parse(
    JSON.stringify(projected, (key, value: unknown) => {
      if (key === "storePath" && value === storePath) {
        return path.relative(root, storePath);
      }
      return key === "epoch" ? "<owner-epoch>" : value;
    }),
  ) as typeof projected;
}

function filesUnder(root: string): string[] {
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(root, entry.name);
    return entry.isDirectory() ? filesUnder(full) : entry.isFile() ? [full] : [];
  });
}

/** Every file in durable state that still holds the given bytes, raw or base64. */
function durableFilesHolding(stateDir: string, canary: string): string[] {
  const needles = [Buffer.from(canary), Buffer.from(Buffer.from(canary).toString("base64"))];
  return filesUnder(stateDir).filter((file) => {
    const bytes = fs.readFileSync(file);
    return needles.some((needle) => bytes.includes(needle));
  });
}

/** Run a turn whose due delegate is claimed and then crashes inside the spawn. */
async function crashWhileClaimed(
  gateway: Gateway,
  form: DelegateForm,
  options: { attachmentCanary?: string } = {},
): Promise<void> {
  const crash = crashInsideSpawn();
  spawnSubagentDirectMock.mockImplementationOnce(crash.hang);
  const turn = electDelegate(gateway, form, {
    runId: `claimed-${form}`,
    task: "publish the release notes",
    delaySeconds: 0,
    ...(form === "tool" && options.attachmentCanary
      ? { attachmentCanary: options.attachmentCanary }
      : {}),
  });
  await Promise.race([
    crash.spawnEntered,
    turn.then(() => {
      throw harnessFault("the turn finished without reaching the spawn owner");
    }),
  ]);
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  vi.setSystemTime(START_MS);
  spawnSubagentDirectMock.mockImplementation(acceptSpawn());
  getReplyFromConfigMock.mockImplementation(async () => ({ text: "continued" }));
});

afterEach(() => {
  spawnSubagentDirectMock.mockReset();
  getReplyFromConfigMock.mockReset();
  vi.useRealTimers();
});

afterAll(() => {
  expect(harnessFaults, "harness faults, including inside expected-red tests").toEqual([]);
});

describe("RFC §5.4.4 pre-spawn custody handoff: an unresolved claim is at-most-once (Q3)", () => {
  const CLAIM_CANARY = "custody-conjecture-claimed-attachment-canary-2c81d4";

  it.each(["tool", "token"] as const)(
    "[§5.4 re-home] %s form, boundary 2/3: restart spawns no second child, leaves exactly one interrupted notice, and releases the payload",
    async (form) => {
      await withGateway(async (gateway, stateDir) => {
        await crashWhileClaimed(gateway, form, { attachmentCanary: CLAIM_CANARY });
        expect(spawnedTasks()).toHaveLength(1);
        if (form === "tool") {
          expect(durableFilesHolding(stateDir, CLAIM_CANARY)).not.toEqual([]);
        }

        let restarted = await restartGateway();
        await restarted.runStartupRecovery();

        expect(spawnedTasks()).toHaveLength(1);
        const notices = await restarted.interruptedNotices();
        expect(notices).toHaveLength(1);
        expect(notices[0]).toContain("publish the release notes");
        expect(durableFilesHolding(stateDir, CLAIM_CANARY)).toEqual([]);

        restarted = await restartGateway();
        await restarted.runStartupRecovery();
        expect(spawnedTasks()).toHaveLength(1);
        expect(await restarted.interruptedNotices()).toHaveLength(1);
      });
    },
  );

  it.each(["tool", "token"] as const)(
    "%s form, boundary 2/3: the claimed delegate is never silently dropped by a restart (§5.4.9 item 1)",
    async (form) => {
      await withGateway(async (gateway) => {
        await crashWhileClaimed(gateway, form);

        const restarted = await restartGateway();
        await restarted.runStartupRecovery();

        const replayed = spawnedTasks().length > 1;
        const reported = (await restarted.interruptedNotices()).length === 1;
        expect(replayed || reported).toBe(true);
      });
    },
  );
});

describe("RFC §5.4.9 item 1: queued work survives a restart until it is claimed", () => {
  it.each(["tool", "token"] as const)(
    "a queued %s-form continue_delegate spawns exactly once after a restart, at its due time",
    async (form) => {
      await withGateway(async (gateway) => {
        await electDelegate(gateway, form, {
          runId: `queued-${form}`,
          task: "reconcile the ledger",
          delaySeconds: 60,
        });
        expect(spawnedTasks()).toEqual([]);

        let restarted = await restartGateway();
        await restarted.runStartupRecovery();
        expect(spawnedTasks()).toEqual([]);

        vi.setSystemTime(START_MS + 61_000);
        restarted = await restartGateway();
        await restarted.runStartupRecovery();
        expect(spawnedTasks()).toHaveLength(1);
        expect(spawnedTasks()[0]).toContain("reconcile the ledger");

        restarted = await restartGateway();
        await restarted.runStartupRecovery();
        expect(spawnedTasks()).toHaveLength(1);
      });
    },
  );

  it.each(["tool", "token"] as const)(
    "a queued %s-form continue_work election fires exactly one turn after a restart, at its due time",
    async (form) => {
      await withGateway(async (gateway) => {
        if (form === "tool") {
          const requests: Array<{ reason: string; delaySeconds: number }> = [];
          await gateway
            .workTool(requests)
            .execute("work-call", { reason: "finish the audit", delaySeconds: 60 });
          await gateway.completeTurn({
            runId: "work-tool",
            finalText: "turn done",
            continueWorkRequests: requests,
          });
        } else {
          await gateway.completeTurn({
            runId: "work-token",
            finalText: "turn done\nCONTINUE_WORK:60",
          });
        }

        let restarted = await restartGateway();
        await restarted.runStartupRecovery();
        expect(continuationWakeTurns()).toEqual([]);

        vi.setSystemTime(START_MS + 61_000);
        restarted = await restartGateway();
        await restarted.runStartupRecovery();
        expect(continuationWakeTurns()).toHaveLength(1);

        restarted = await restartGateway();
        await restarted.runStartupRecovery();
        expect(continuationWakeTurns()).toHaveLength(1);
      });
    },
  );
});

describe("RFC §5.4.3 election replacement is one atomic owner-conditioned commit", () => {
  // An election made while its turn is still running is parked until that turn
  // ends, with its hedge due at maxDelayMs (300 s by default). A later election
  // for the same session supersedes the parked one. Recovering just after the
  // hedge is inside the dispatcher's backlog-fold grace (2 x maxDelayMs), so a
  // second live election would fire its own turn instead of being folded.
  const PARKED_HEDGE_DUE_MS = START_MS + 300_000;
  async function electWhileOwnerBusy(gateway: Gateway, runId: string, reason: string) {
    const requests: Array<{ reason: string; delaySeconds: number }> = [];
    await gateway.workTool(requests).execute(`${runId}-call`, { reason, delaySeconds: 0 });
    await gateway.completeTurn({ runId, finalText: "turn done", continueWorkRequests: requests });
  }

  it("a crash right after the replacement commits leaves exactly one live election, the replacement", async () => {
    await withGateway(async (gateway) => {
      gateway.beginOwnerReplyRun();
      await electWhileOwnerBusy(gateway, "turn-a", "parked follow-up");
      await electWhileOwnerBusy(gateway, "turn-b", "replacement follow-up");

      vi.setSystemTime(PARKED_HEDGE_DUE_MS + 1_000);
      let restarted = await restartGateway();
      await restarted.runStartupRecovery();
      const wakes = continuationWakeTurns();
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("replacement follow-up");
      expect(wakes[0]).not.toContain("parked follow-up");

      restarted = await restartGateway();
      await restarted.runStartupRecovery();
      expect(continuationWakeTurns()).toHaveLength(1);
    });
  });

  it("the pre-replacement state: a crash before the second election leaves exactly the parked election live", async () => {
    await withGateway(async (gateway) => {
      gateway.beginOwnerReplyRun();
      await electWhileOwnerBusy(gateway, "turn-a", "parked follow-up");

      vi.setSystemTime(PARKED_HEDGE_DUE_MS + 1_000);
      const restarted = await restartGateway();
      await restarted.runStartupRecovery();
      const wakes = continuationWakeTurns();
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("parked follow-up");
    });
  });
});

describe("RFC §5.4.2 / §9.2.2 item 4: post-compaction release and queue insert", () => {
  it.each(["tool", "token"] as const)(
    "%s form: a crash after the release commits re-releases nothing from the staged delegate",
    async (form) => {
      await withGateway(async (gateway) => {
        await releaseAndCrashInsideDrain(gateway, form);
        expect(spawnedTasks()).toHaveLength(1);

        const restarted = await restartGateway();
        // Continuation recovery must not release the staged delegate a second
        // time; the queue entry is the only remaining custody.
        await restarted.runContinuationRecovery();
        expect(spawnedTasks()).toHaveLength(1);
        const queued = (await restarted.pendingOwnerDeliveries()).filter(
          (entry) => entry.kind === "postCompactionDelegate",
        );
        expect(queued).toHaveLength(1);
      });
    },
  );

  // What the next start does with that entry is in custody-conjecture.postgres.test.ts: on SQLite
  // it is left waiting, because continuation is off there.
});

describe("RFC §5.4.4 reset at any boundary", () => {
  const CANARY = "custody-conjecture-attachment-canary-7f3e9b";

  async function queueWorkAndAttachedDelegate(gateway: Gateway) {
    await gateway.delegateTool("reset-tool").execute("reset-tool-call", {
      task: "review the attached notes",
      delaySeconds: 60,
      attachments: [{ name: "notes.txt", content: CANARY, encoding: "utf8" }],
    });
    await gateway.completeTurn({
      runId: "reset-token",
      finalText: "turn done\n[[CONTINUE_DELEGATE: token delegate before reset +60s]]",
    });
    const requests: Array<{ reason: string; delaySeconds: number }> = [];
    await gateway
      .workTool(requests)
      .execute("reset-work-call", { reason: "election before reset", delaySeconds: 60 });
    await gateway.completeTurn({
      runId: "reset-work",
      finalText: "turn done",
      continueWorkRequests: requests,
    });
    await gateway.completeTurn({
      runId: "reset-work-token",
      finalText: "turn done\nCONTINUE_WORK:90",
    });
  }

  it("control: without a reset, the same queued work all fires after a restart", async () => {
    await withGateway(async (gateway) => {
      await queueWorkAndAttachedDelegate(gateway);

      vi.setSystemTime(START_MS + 91_000);
      const restarted = await restartGateway();
      await restarted.runStartupRecovery();
      expect(spawnedTasks()).toHaveLength(2);
      expect(continuationWakeTurns()).toHaveLength(2);
    });
  });

  // karmaterminal/openclaw#1271: a head swap is not a decision to cancel.
  it("reset keeps queued delegates and elections from both forms with their attachment; each fires once after restarts", async () => {
    await withGateway(async (gateway, stateDir) => {
      await queueWorkAndAttachedDelegate(gateway);
      expect(durableFilesHolding(stateDir, CANARY)).not.toEqual([]);

      await gateway.resetOwnerSession();

      expect(durableFilesHolding(stateDir, CANARY)).not.toEqual([]);
      vi.setSystemTime(START_MS + 91_000);
      let restarted = await restartGateway();
      await restarted.runStartupRecovery();
      expect(spawnedTasks()).toHaveLength(2);
      expect(continuationWakeTurns()).toHaveLength(2);

      restarted = await restartGateway();
      await restarted.runStartupRecovery();
      expect(spawnedTasks()).toHaveLength(2);
      expect(continuationWakeTurns()).toHaveLength(2);
    });
  });

  it.each(["tool", "token"] as const)(
    "a claimed %s-form delegate (boundary 2/3) that reset keeps spawns no second child after a restart, and the payload is gone",
    async (form) => {
      await withGateway(async (gateway, stateDir) => {
        const canary = "custody-conjecture-reset-claimed-canary-91b0e7";
        await crashWhileClaimed(gateway, form, form === "tool" ? { attachmentCanary: canary } : {});
        if (form === "tool") {
          expect(durableFilesHolding(stateDir, canary)).not.toEqual([]);
        }

        await gateway.resetOwnerSession();

        // Row 2 / ROUND 4 (Option A): forgetting happens immediately at /reset for BOTH tool
        // (with attachment) and token (no attachment) active claims, leaving only the minimal
        // non-content fencing record and zero task/canary bytes on disk.
        expect(durableFilesHolding(stateDir, canary)).toEqual([]);
        const { listContinuationRecords } = await import("./custody/custody-store.js");
        const afterResetRecords = await listContinuationRecords({
          ownerSessionKey: OWNER,
          kinds: ["delegate"],
        });
        expect(afterResetRecords).toHaveLength(1);
        expect(afterResetRecords[0]).toMatchObject({
          status: "running",
          phase: "Held after session reset: payload released",
        });
        expect(afterResetRecords[0]?.attachmentId).toBeUndefined();
        expect(afterResetRecords[0]?.stateJson).not.toContain("publish the release notes");
        expect(afterResetRecords[0]?.stateJson).not.toContain(canary);

        let restarted = await restartGateway();
        await restarted.runStartupRecovery();
        expect(spawnedTasks()).toHaveLength(1);
        expect(await restarted.interruptedNotices()).toHaveLength(0);
        expect(durableFilesHolding(stateDir, canary)).toEqual([]);

        restarted = await restartGateway();
        await restarted.runStartupRecovery();
        expect(spawnedTasks()).toHaveLength(1);
        expect(await restarted.interruptedNotices()).toHaveLength(0);
        expect(durableFilesHolding(stateDir, canary)).toEqual([]);
      });
    },
  );

  it("[§5.4 re-home] delete releases the attachment payload immediately, not at the next startup (§5.4.9 item 6)", async () => {
    await withGateway(async (gateway, stateDir) => {
      await queueWorkAndAttachedDelegate(gateway);
      expect(durableFilesHolding(stateDir, CANARY)).not.toEqual([]);

      await gateway.resetOwnerSession("delete");

      // At C the payload file waited for the startup custody reconcile.
      expect(durableFilesHolding(stateDir, CANARY)).toEqual([]);
    });
  });
});

describe("RFC §2.2/§2.6 tool and token forms converge on one custody record (§9.2.2 item 5)", () => {
  it("a delayed delegate reaches the spawn owner identically from the tool and the token form", async () => {
    await withGateway(async (gateway) => {
      for (const form of ["tool", "token"] as const) {
        await electDelegate(gateway, form, {
          runId: `parity-${form}`,
          task: "summarize the incident",
          delaySeconds: 60,
          mode: "silent-wake",
        });
      }
      vi.setSystemTime(START_MS + 61_000);
      const restarted = await restartGateway();
      await restarted.runStartupRecovery();

      expect(spawnSubagentDirectMock).toHaveBeenCalledTimes(2);
      const [fromTool, fromToken] = spawnSubagentDirectMock.mock.calls.map((call) =>
        spawnProjection(call),
      );
      expect(fromTool).toEqual(fromToken);
      expect(fromTool?.request).toMatchObject({ silentAnnounce: true, wakeOnReturn: true });
    });
  });

  it("a post-compaction delegate reaches the spawn owner identically from the tool and the token form", async () => {
    const projections: Array<ReturnType<typeof spawnProjection>> = [];
    for (const form of ["tool", "token"] as const) {
      await withGateway(async (gateway, stateDir) => {
        await electDelegate(gateway, form, {
          runId: "parity",
          task: "restore the plan",
          delaySeconds: 0,
          mode: "post-compaction",
        });
        const crash = crashInsideSpawn();
        spawnSubagentDirectMock.mockImplementationOnce(crash.hang);
        await gateway.releaseAfterCompaction("parity-compaction");
        await crash.spawnEntered;
        projections.push(spawnProjection(spawnSubagentDirectMock.mock.calls[0], stateDir));
      });
      spawnSubagentDirectMock.mockClear();
    }
    expect(projections).toHaveLength(2);
    expect(projections[0]).toEqual(projections[1]);
  });

  it("a delayed continue_work election wakes the session identically from the tool and the token form", async () => {
    const wakes: string[] = [];
    for (const form of ["tool", "token"] as const) {
      await withGateway(async (gateway) => {
        if (form === "tool") {
          const requests: Array<{ reason: string; delaySeconds: number }> = [];
          await gateway
            .workTool(requests)
            .execute("parity-work", { reason: "finish the audit", delaySeconds: 60 });
          await gateway.completeTurn({
            runId: "parity",
            finalText: "turn done",
            continueWorkRequests: requests,
          });
        } else {
          await gateway.completeTurn({ runId: "parity", finalText: "turn done\nCONTINUE_WORK:60" });
        }
        vi.setSystemTime(START_MS + 61_000);
        const restarted = await restartGateway();
        await restarted.runStartupRecovery();
        expect(continuationWakeTurns()).toHaveLength(1);
        // Only the tool form carries a reason; provenance names per-record ids.
        wakes.push(
          (continuationWakeTurns()[0] ?? "").replace(/ (Prior reason:|\[provenance\]).*$/, ""),
        );
      });
      getReplyFromConfigMock.mockClear();
      vi.setSystemTime(START_MS);
    }
    expect(wakes).toHaveLength(2);
    expect(wakes[0]).toBe(wakes[1]);
    expect(wakes[0]).toMatch(/^\[continuation:wake\] Turn 1\//);
  });
});

it("continue_delegate receipt precedes child spawn at turn end", async () => {
  await withGateway(async (gateway) => {
    const receipt = await gateway
      .delegateTool("accepted-run")
      .execute("accepted-call", { task: "audit the ledger" });
    expect(receipt?.details).toMatchObject({ status: "scheduled" });
    expect(spawnedTasks()).toEqual([]);
    await gateway.completeTurn({ runId: "accepted-run", finalText: "turn done" });
    expect(spawnedTasks()).toEqual([expect.stringContaining("audit the ledger")]);
  });
});

describe("RFC §2.5 / §5.4 unchanged: request_compaction has no durable custody", () => {
  it("a compaction request in flight at a crash leaves nothing to replay", async () => {
    await withGateway(async (gateway) => {
      const triggerCompaction = vi.fn(() => new Promise<never>(() => {}));
      const result = await gateway
        .compactionTool(triggerCompaction)
        .execute("compact-call", { reason: "context pressure at 95%" });
      expect(result.details).toMatchObject({ status: "compaction_requested" });
      expect(triggerCompaction).toHaveBeenCalledTimes(1);

      const restarted = await restartGateway();
      await restarted.runStartupRecovery();
      expect(triggerCompaction).toHaveBeenCalledTimes(1);
      expect(await restarted.pendingOwnerDeliveries()).toEqual([]);
      expect(spawnedTasks()).toEqual([]);
      expect(continuationWakeTurns()).toEqual([]);
    });
  });
});
