import { expectDefined } from "@openclaw/normalization-core";
import { expect, vi } from "vitest";
import { loadDeliveryQueueEntryInDatabase } from "../../infra/delivery-queue-sqlite-bound.js";
import { recoverPendingSessionDeliveries } from "../../infra/session-delivery-queue-recovery.js";
import {
  loadPendingSessionDeliveries,
  loadPendingSessionDelivery,
} from "../../infra/session-delivery-queue-storage.js";
import { SESSION_DELIVERY_QUEUE_NAME } from "../../infra/session-delivery-queue.records.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { executeOpenClawStateWorker } from "../../state/openclaw-state-worker-store.js";
import { CONTINUATION_SPAWN_INTERRUPTED_NOTICE_TAG } from "./custody/spawn-interrupted-notice.js";
import { captureContinuationQueueContext } from "./queue-context.js";

function listHeld(
  context: ReturnType<typeof captureContinuationQueueContext>,
  sourceSessionKey: string,
) {
  return executeOpenClawStateWorker(context, {
    type: "sessionDelivery.listHeld",
    input: { sourceSessionKey },
  });
}

export async function expectNoInterruption(sessionKey: string) {
  const context = captureContinuationQueueContext();
  expect(await loadPendingSessionDeliveries(context)).not.toContainEqual(
    expect.objectContaining({
      sessionKey,
      kind: "systemEvent",
      text: expect.stringContaining(CONTINUATION_SPAWN_INTERRUPTED_NOTICE_TAG),
    }),
  );
  await expect(listHeld(context, sessionKey)).resolves.toEqual([]);
}

export async function expectHeldInterruption(
  params: {
    sessionKey: string;
    task: string;
    childRunId?: string;
    events: readonly (readonly unknown[])[];
  } & ({ recordId: string } | { queueEntryId: string }),
) {
  const context = captureContinuationQueueContext();
  await expect(loadPendingSessionDeliveries(context)).resolves.toEqual([]);
  const held = await listHeld(context, params.sessionKey);
  const source =
    "recordId" in params ? `record:${params.recordId}` : `queue-entry:${params.queueEntryId}`;
  expect(held).toEqual([
    { id: expect.any(String), sourceRecordId: "recordId" in params ? params.recordId : undefined },
  ]);
  const { id } = expectDefined(held[0], "held interruption notice");
  const stored = loadDeliveryQueueEntryInDatabase(
    openOpenClawStateDatabase(),
    SESSION_DELIVERY_QUEUE_NAME,
    id,
  );
  expect(stored).toMatchObject({
    kind: "systemEvent",
    sessionKey: params.sessionKey,
    idempotencyKey: `continuation-spawn-interrupted:${source}`,
    text: expect.stringContaining(`Task: ${params.task}`),
  });
  if (params.childRunId) {
    expect(stored).toHaveProperty("text", expect.stringContaining(params.childRunId));
  }
  const texts = params.events.map(([text]) => text);
  expect(texts).not.toContainEqual(
    expect.stringContaining(CONTINUATION_SPAWN_INTERRUPTED_NOTICE_TAG),
  );
  expect(texts).not.toContainEqual(expect.stringContaining(params.task));
  await expect(loadPendingSessionDelivery(id, context)).resolves.toBeNull();
  const deliver = vi.fn();
  const drain = await recoverPendingSessionDeliveries({
    queueContext: context,
    deliver,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  expect(deliver).not.toHaveBeenCalled();
  expect(drain).toMatchObject({ held: 1, recovered: 0 });
  return stored;
}
