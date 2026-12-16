// Continuation (karmaterminal): /continuations cancel is the explicit "stop the search"
// (karmaterminal/openclaw#1271). Real command handler and real custody.
import { expect, it } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { assignSessionOwner, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { recoverPendingProducedSessionDeliveries } from "../../gateway/server-restart-sentinel.js";
import {
  enqueueSessionDelivery,
  loadPendingSessionDeliveries,
} from "../../infra/session-delivery-queue-storage.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { bindCommandOwnerAuthority } from "../command-owner-authority.js";
import {
  readCustodyRecordForTest,
  useContinuationCustodyTestState,
} from "../continuation/custody/custody.test-support.js";
import {
  consumePendingDelegates,
  enqueuePendingDelegate,
  markPendingDelegateSpawnAccepted,
} from "../continuation/delegate-store.js";
import { enqueuePendingWork } from "../continuation/work-store.test-support.js";
import { handleContinuationsCommand } from "./commands-continuations.js";
import { baseCommandTestConfig, buildCommandTestParams } from "./commands.test-harness.js";

useContinuationCustodyTestState();

const sessionKey = "agent:main:main";

it("requires an admitted admin and records one item- and destination-specific decision per held notice", async () => {
  const queueContext = captureOpenClawStateWorkerContext();
  const destination = "agent:main:reviewed";
  await replaceSessionEntry(
    { agentId: "main", sessionKey: destination },
    { sessionId: "reviewed", lifecycleRevision: "r1", updatedAt: 1 },
  );
  const owner = { type: "human" as const, id: "receiver" };
  assignSessionOwner({ agentId: "main", sessionKey: destination }, { owner, assignedBy: owner });
  const content = "private interruption";
  const enqueue = (label: string) =>
    enqueueSessionDelivery(
      {
        kind: "systemEvent",
        sessionKey,
        text: content,
        awaitPromptAdoption: true,
        idempotencyKey: `continuation-spawn-interrupted:queue-entry:${label}`,
      },
      queueContext,
    );
  const [first, second] = await Promise.all([enqueue("first"), enqueue("second")]);
  const db = openOpenClawStateDatabase().db;
  const unrecognized = db
    .prepare(
      `UPDATE delivery_queue_entries SET entry_json = json_set(entry_json, '$.recipientAuthority', json(?))
     WHERE queue_name = 'session' AND id = ? RETURNING entry_json`,
    )
    .get(JSON.stringify({ state: "unrecognized" }), second);
  expect(typeof unrecognized?.entry_json).toBe("string");
  const recover = () =>
    recoverPendingProducedSessionDeliveries({
      deps: {} as never,
      queueContext,
      log: { info() {}, warn() {}, error() {} },
    });
  await expect(recover()).resolves.toMatchObject({ held: 2, recovered: 0 });
  async function command(body: string, scopes: string[]) {
    const params = buildCommandTestParams(`/continuations ${body}`, baseCommandTestConfig);
    params.command.senderIsOwner = true;
    bindCommandOwnerAuthority(params.ctx, {
      isCurrent: () => true,
      operatorAuthority: createTestOperatorAuthority({ profileId: "reviewer", scopes }),
    });
    return (await handleContinuationsCommand(params, true))?.reply?.text ?? "";
  }
  for (const body of [
    "held",
    `inspect ${first}`,
    `release ${first} ${destination}`,
    `drop ${first}`,
  ]) {
    expect(await command(body, ["operator.write"])).toContain("administrator is required");
  }
  const admin = ["operator.admin"];
  const list = await command("held", admin);
  expect(list).toContain(first);
  expect(list).toContain(second);
  expect(list).not.toContain(content);
  expect(await command(`inspect ${first}`, admin)).not.toContain(content);
  expect(await command(`release ${first}`, admin)).toContain("destination");
  expect(await command(`release ${first} ${destination}`, admin)).toContain("decision recorded");
  expect(await command(`release ${first} ${destination}`, admin)).toContain("already has");
  expect(await command(`drop ${first}`, admin)).toContain("already has");
  expect(await command(`drop ${second}`, admin)).toContain("decision recorded");
  expect(await command(`drop ${second}`, admin)).toContain("already has");
  expect(await command(`release ${second} ${destination}`, admin)).toContain("already has");
  expect(await loadPendingSessionDeliveries(queueContext)).toMatchObject([
    {
      sessionKey: destination,
      text: content,
      recipientAuthority: { noticeTarget: { ownerId: owner.id, sessionKey: destination } },
    },
  ]);
  for (const [id, action] of [
    [first, "release"],
    [second, "drop"],
  ] as const) {
    const row = db
      .prepare(
        "SELECT entry_json FROM delivery_queue_entries WHERE queue_name='session' AND id=? AND status='notice_disposed'",
      )
      .get(id);
    const audited = JSON.parse(String(row?.entry_json));
    expect(audited.decision).toMatchObject({
      entryId: id,
      action,
      role: "operator.admin",
      actor: "reviewer",
    });
    expect(JSON.parse(audited.originalEntryJson)).toMatchObject({ id, sessionKey, text: content });
    if (id === second) {
      expect(audited.originalEntryJson).toBe(unrecognized?.entry_json);
    }
    expect(await command(`inspect ${id}`, admin)).not.toContain(content);
  }
});

async function electWork(reason: string): Promise<string> {
  const now = Date.now();
  const work = await enqueuePendingWork({
    sessionKey,
    hop: 1,
    delayMs: 60_000,
    electedAt: now,
    dueAt: now + 60_000,
    maxChainLength: 8,
    reason,
  });
  return work!.flowId!;
}

async function runCommand(body: string, owner = true) {
  const params = buildCommandTestParams(body, baseCommandTestConfig);
  params.command.senderIsOwner = owner;
  return (await handleContinuationsCommand(params, true))?.reply?.text ?? "";
}

it("cancels exactly the named records and replies with a receipt for each", async () => {
  const keep = await enqueuePendingDelegate(sessionKey, {
    task: "keep searching the east wing",
    delayMs: 60_000,
  });
  const stop = await enqueuePendingDelegate(sessionKey, {
    task: "search the winter annex",
    delayMs: 60_000,
  });
  const stopWork = await electWork("come back to the annex search");
  const keepWork = await electWork("come back to the east wing");
  const admitted = await enqueuePendingDelegate(sessionKey, { task: "already running" });
  const [claimed] = await consumePendingDelegates(sessionKey);
  expect(claimed?.flowId).toBe(admitted.recordId);
  expect(await markPendingDelegateSpawnAccepted(claimed!, "agent:main:subagent:running")).toBe(
    true,
  );
  const foreign = await enqueuePendingDelegate("agent:main:other", { task: "another session's" });

  const listing = await runCommand("/continuations");
  for (const recordId of [keep.recordId, stop.recordId, stopWork, keepWork]) {
    expect(listing).toContain(recordId);
  }
  expect(listing).not.toContain(admitted.recordId);
  expect(listing).not.toContain(foreign.recordId);

  const receipt = await runCommand(
    `/continuations cancel ${stop.recordId} ${stopWork} ${admitted.recordId} ${foreign.recordId}`,
  );

  expect(receipt.split("\n")).toEqual([
    "Continuation cancel receipt:",
    `• ${stop.recordId} · delegate · was queued → cancelled`,
    `• ${stopWork} · work · was queued → cancelled`,
    `• ${admitted.recordId} · delegate · was succeeded → handed-off (child agent:main:subagent:running)`,
    `• ${foreign.recordId} → not-found`,
  ]);
  expect(await readCustodyRecordForTest(stop.recordId)).toMatchObject({
    status: "cancelled",
    phase: "Cancelled by owner",
  });
  expect(await readCustodyRecordForTest(stopWork)).toMatchObject({ status: "cancelled" });
  for (const recordId of [keep.recordId, keepWork, foreign.recordId]) {
    expect(await readCustodyRecordForTest(recordId)).toMatchObject({ status: "queued" });
  }
  expect(await readCustodyRecordForTest(admitted.recordId)).toMatchObject({
    status: "succeeded",
  });
});

it("refuses cancel from a sender who is not the owner and ends nothing", async () => {
  const stop = await enqueuePendingDelegate(sessionKey, { task: "not yours to stop" });

  const reply = await runCommand(`/continuations cancel ${stop.recordId}`, false);

  expect(reply).toContain("owner-only");
  expect(await readCustodyRecordForTest(stop.recordId)).toMatchObject({ status: "queued" });
});

it("surfaces held unproven claims, held fold cohorts, and refused completions without exposing payloads", async () => {
  const { annotateContinuationFoldCohort, claimContinuationSpawnAttempt } =
    await import("../continuation/custody/custody-store.js");
  const { subagentRuns } =
    await import("../../agents/subagents/registry/subagent-registry-memory.js");

  const secretTask = "SECRET-HELD-CLAIM-PAYLOAD-8841";
  const secretResult = "SECRET-REFUSED-COMPLETION-PAYLOAD-9921";
  const heldClaim = await enqueuePendingDelegate(sessionKey, { task: secretTask });
  const claimed = await claimContinuationSpawnAttempt({
    recordId: heldClaim.recordId,
    ownerSessionKey: sessionKey,
    expectedRevision: heldClaim.revision,
    now: Date.now(),
  });
  expect(claimed.outcome).toBe("claimed");

  await annotateContinuationFoldCohort({
    cohortId: "continuation-fold-held-inspect-300",
    ownerSessionKey: sessionKey,
    amount: 300,
    records: [],
    now: Date.now(),
    initialState: "held",
    initialPayer: "requester-incarnation-unproven",
  });

  const refusedRunId = "refused-upgrade-run-inspect-1";
  subagentRuns.set(refusedRunId, {
    runId: refusedRunId,
    childSessionKey: "agent:main:subagent:refused-inspect-child",
    requesterSessionKey: sessionKey,
    requesterDisplayKey: sessionKey,
    task: "SECRET-REFUSED-TASK-7711",
    cleanup: "keep",
    createdAt: Date.now() - 1000,
    execution: { status: "terminal", startedAt: Date.now() - 1000, endedAt: Date.now() - 500 },
    delivery: { status: "discarded" },
    suppressCompletionDelivery: true,
    completion: { required: true, resultText: secretResult },
  });
  try {
    const listing = await runCommand("/continuations");
    expect(listing).toContain(heldClaim.recordId);
    expect(listing).toContain("held");
    expect(listing).toContain("continuation-fold-held-inspect-300");
    expect(listing).toContain("300");
    expect(listing).toContain(refusedRunId);
    expect(listing).not.toContain(secretTask);
    expect(listing).not.toContain(secretResult);
    expect(listing).not.toContain("SECRET-REFUSED-TASK-7711");
  } finally {
    subagentRuns.delete(refusedRunId);
  }
});

it("lists a running claim with stored occurrence as held without payload when current owner is unreadable", async () => {
  const { claimContinuationSpawnAttempt, annotateContinuationFoldCohort } =
    await import("../continuation/custody/custody-store.js");
  const secretTask = "SECRET-UNREADABLE-OWNER-TASK-5512";
  const row = await enqueuePendingDelegate(sessionKey, { task: secretTask });
  const claimed = await claimContinuationSpawnAttempt({
    recordId: row.recordId,
    ownerSessionKey: sessionKey,
    expectedRevision: row.revision,
    now: Date.now(),
    stateJson: JSON.stringify({
      ...JSON.parse(row.stateJson),
      claimedRequesterOccurrence: { sessionId: "orig-sess", lifecycleRevision: "orig-rev" },
    }),
  });
  expect(claimed.outcome).toBe("claimed");

  await annotateContinuationFoldCohort({
    cohortId: "continuation-fold-unknown-amt-inspect",
    ownerSessionKey: sessionKey,
    amount: 1,
    amountUnknown: true,
    records: [],
    now: Date.now(),
    initialState: "held",
    initialPayer: "requester-incarnation-unproven",
  });

  const listing = await runCommand("/continuations");
  expect(listing).toContain(row.recordId);
  expect(listing).toContain("Held recovery claims");
  expect(listing).not.toContain("Continuation elections (");
  expect(listing).not.toContain(secretTask);
  expect(listing).toContain("continuation-fold-unknown-amt-inspect");
  expect(listing).toContain("unknown amount");
});

it("does not report a spawn-interrupted delegate whose notice was already delivered as suppressed", async () => {
  const { updateContinuationRecords } = await import("../continuation/custody/custody-store.js");
  const row = await enqueuePendingDelegate(sessionKey, { task: "already delivered notice task" });
  const updated = await updateContinuationRecords(
    [
      {
        recordId: row.recordId,
        ownerSessionKey: sessionKey,
        expectedRevision: row.revision,
        patch: {
          status: "failed",
          phase: "Delegate spawn interrupted before admission could be proven",
          failureReason: "spawn-interrupted",
          terminalNoticePending: null,
        },
      },
    ],
    { now: Date.now() },
  );
  expect(updated.outcome).toBe("applied");

  const listing = await runCommand("/continuations");
  expect(listing).not.toContain(row.recordId);
  expect(listing).not.toContain("held: interrupted notice suppressed");
});
