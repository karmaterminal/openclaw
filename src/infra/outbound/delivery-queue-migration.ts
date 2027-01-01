import { randomUUID } from "node:crypto";
import { createRenderedMessageBatchPlan } from "../../channels/message/rendered-batch.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveOutboundMediaMaxBytes } from "../../media/configured-max-bytes.js";
import type { HookRunner } from "../../plugins/hooks.js";
import {
  movePendingDeliveryQueueEntryNamespace,
  replacePendingDeliveryQueueEntry,
} from "../delivery-queue-sqlite-namespace.js";
import {
  countPendingDeliveryQueueEntriesForMaintenance,
  terminalizePendingDeliveryQueueEntry,
} from "../delivery-queue-sqlite.js";
import { resolveDeliveryQueueAttemptCount } from "../delivery-queue-sqlite.types.js";
import { isDeliveryRecoveryRetryEligible } from "../delivery-recovery.shared.js";
import {
  collectPayloadMediaSources,
  resolveOutboundMediaAccessForSend,
} from "./deliver-payload.js";
import { prepareOutboundPayloadBatch } from "./deliver-prepare.js";
import { markDurableDeliveryQueued, settleDurableDelivery } from "./delivery-completion.js";
import {
  collectEntrySpoolPaths,
  releaseSpoolArtifacts,
  stageQueuePayloadMedia,
} from "./delivery-queue-media-spool.js";
import {
  cancelDeliveryQueueMediaRetention,
  DELIVERY_QUEUE_MEDIA_STAGING_QUEUE_NAME,
  LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
  OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
  OUTBOUND_DELIVERY_QUEUE_NAME,
  OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
} from "./delivery-queue-media-staging.js";
import { projectQueuedDeliveryOptions } from "./delivery-queue-projection.js";
import { reconcileUnknownQueuedDelivery } from "./delivery-queue-reconciliation.js";
import { resolveUnknownSendRecovery } from "./delivery-queue-recovery-policy.js";
import type { RecoveryLogger } from "./delivery-queue-recovery.js";
import {
  loadLegacyPendingDeliveries,
  loadPendingLegacyDeliveryPreparations,
  loadPendingDeliveryMigrations,
  type LegacyQueuedDelivery,
  type LegacyQueuedDeliveryPreparation,
  type QueuedDelivery,
} from "./delivery-queue-storage.js";
import {
  preparedOutboundPayloads,
  createUnavailablePreparedOutboundBatch,
  mapPreparedOutboundAcceptedPayloads,
  projectPreparedOutboundBatchForStorage,
} from "./prepared-batch.js";
import { normalizeOutboundReplyFacts } from "./reply-policy.js";

const LEGACY_PREPARATION_LEASE_MS = 5 * 60_000;

function withLegacyPreparationLease(
  entry: LegacyQueuedDeliveryPreparation,
  ownerId: string,
): LegacyQueuedDeliveryPreparation {
  return {
    ...entry,
    retainOnFailure: true,
    legacyPreparationOwnerId: ownerId,
    legacyPreparationLeaseExpiresAt: Date.now() + LEGACY_PREPARATION_LEASE_MS,
  };
}

function hasActiveLegacyPreparationLease(entry: LegacyQueuedDeliveryPreparation): boolean {
  return Boolean(
    entry.legacyPreparationOwnerId &&
    typeof entry.legacyPreparationLeaseExpiresAt === "number" &&
    entry.legacyPreparationLeaseExpiresAt > Date.now(),
  );
}

function buildLegacyPreparationParams(entry: LegacyQueuedDelivery, cfg: OpenClawConfig) {
  const reply = normalizeOutboundReplyFacts({
    reply: entry.reply,
    replyToId: entry.replyToId,
    replyToMode: entry.replyToMode,
  });
  return {
    cfg,
    ...projectQueuedDeliveryOptions(entry),
    queuePolicy: entry.queuePolicy,
    requireUnknownSendReconciliation: entry.requireUnknownSendReconciliation,
    payloads: entry.payloads,
    reply,
    replyPayloadSendingHook: entry.replyPayloadSendingHook,
    deliveryCompletion: entry.deliveryCompletion,
    completionRetention: entry.completionRetention,
  } as const;
}

function releaseLegacyPreparationLease(
  entry: LegacyQueuedDeliveryPreparation,
): LegacyQueuedDeliveryPreparation {
  return {
    ...entry,
    legacyPreparationOwnerId: undefined,
    legacyPreparationLeaseExpiresAt: undefined,
  };
}

/** Holds a claimed legacy row with its original payloads; no modifier has run on it. */
async function holdLegacyPreparation(params: {
  entry: LegacyQueuedDeliveryPreparation;
  reason: string;
  ownerAlreadyUnknown?: boolean;
  log: RecoveryLogger;
  stateDir?: string;
}): Promise<void> {
  const { entry, log, stateDir } = params;
  const replace = (
    expectedEntry: LegacyQueuedDeliveryPreparation,
    replacementEntry: LegacyQueuedDeliveryPreparation,
    status?: "held",
  ) =>
    replacePendingDeliveryQueueEntry({
      queueName: OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
      expectedEntry,
      replacementEntry,
      status,
      stateDir,
    });
  // The lookup may have outlived the lease. Renewing it proves the row is still ours to settle.
  const claimed = withLegacyPreparationLease(entry, entry.legacyPreparationOwnerId ?? randomUUID());
  if (!replace(entry, claimed)) {
    log.warn(`Legacy delivery ${entry.id} preparation ownership changed`);
    return;
  }
  if (claimed.deliveryCompletion && !params.ownerAlreadyUnknown) {
    try {
      await settleDurableDelivery(
        claimed.deliveryCompletion,
        { platformSendStarted: true },
        stateDir,
      );
    } catch (error) {
      replace(claimed, releaseLegacyPreparationLease(claimed));
      log.warn(
        `Legacy delivery ${entry.id} stays pending: its owner could not be marked unknown: ${String(error)}`,
      );
      return;
    }
  }
  const held: LegacyQueuedDeliveryPreparation = {
    ...releaseLegacyPreparationLease(claimed),
    availableAt: undefined,
    producerClaimId: undefined,
    recoveryState: "unknown_after_send",
    lastError: params.reason,
    unresolvedAt: Date.now(),
    // Doctor records no message audit; the Gateway's next recovery emits it for this mark.
    unresolvedAudit: {},
  };
  if (replace(claimed, held, "held")) {
    log.warn(`Legacy delivery ${entry.id} held unresolved: ${params.reason}`);
  }
}

async function prepareLegacyEntryCheckpoint(params: {
  entry: LegacyQueuedDeliveryPreparation;
  cfg: OpenClawConfig;
  log: RecoveryLogger;
  stateDir?: string;
  hookRunner?: HookRunner;
}): Promise<"checkpointed" | "skipped"> {
  const preparationParams = buildLegacyPreparationParams(params.entry, params.cfg);
  const reply = preparationParams.reply;
  if (params.entry.deliveryCompletion) {
    // An owner told unknown means an earlier pass stopped before its hold. Like recovery, ask it
    // first: no later answer may send again or let modifiers replace the content to be held.
    let ownerState: string;
    try {
      const owner = await markDurableDeliveryQueued(
        params.entry.deliveryCompletion,
        params.entry.id,
        undefined,
        params.stateDir,
      );
      ownerState = owner.state;
    } catch (error) {
      replacePendingDeliveryQueueEntry({
        queueName: OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
        expectedEntry: params.entry,
        replacementEntry: releaseLegacyPreparationLease(params.entry),
        stateDir: params.stateDir,
      });
      params.log.warn(
        `Legacy delivery ${params.entry.id} stays pending: its owner could not be read: ${String(error)}`,
      );
      return "skipped";
    }
    if (ownerState === "unknown") {
      await holdLegacyPreparation({
        ...params,
        ownerAlreadyUnknown: true,
        reason: `uncertain platform send: delivery owner reports unknown${params.entry.lastError ? `; last error: ${params.entry.lastError}` : ""}`,
      });
      return "skipped";
    }
  }
  const needsUnknownReconciliation =
    params.entry.recoveryState === "send_attempt_started" ||
    params.entry.recoveryState === "unknown_after_send";
  const legacyUnknownSendReconciliation = needsUnknownReconciliation
    ? await reconcileUnknownQueuedDelivery({
        entry: { ...params.entry, reply },
        payloads: params.entry.payloads,
        cfg: params.cfg,
        warn: (message) => params.log.warn(message),
      })
    : undefined;
  if (needsUnknownReconciliation) {
    const decision = resolveUnknownSendRecovery(
      params.entry,
      legacyUnknownSendReconciliation ?? null,
    );
    if (decision.status === "defer-lookup") {
      const retry: LegacyQueuedDeliveryPreparation = {
        ...releaseLegacyPreparationLease(params.entry),
        retryCount: resolveDeliveryQueueAttemptCount(params.entry) + 1,
        lastAttemptAt: Date.now(),
        lastError: decision.reason,
      };
      replacePendingDeliveryQueueEntry({
        queueName: OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
        expectedEntry: params.entry,
        replacementEntry: retry,
        stateDir: params.stateDir,
      });
      params.log.warn(`Legacy delivery ${params.entry.id} lookup deferred: ${decision.reason}`);
      return "skipped";
    }
    // Recovery needs the prepared batch to prove a cron receipt, which a reconciled row lacks.
    const unproven = decision.status === "sent" && params.entry.cronRunReceipt !== undefined;
    if (decision.status === "unresolved" || unproven) {
      await holdLegacyPreparation({
        ...params,
        reason:
          decision.status === "unresolved"
            ? decision.reason
            : "uncertain platform send: reconciliation did not confirm the complete delivery at its destination",
      });
      return "skipped";
    }
  }
  const prepareForReplay =
    !needsUnknownReconciliation ||
    (params.entry.recoveryState === "send_attempt_started" &&
      legacyUnknownSendReconciliation?.status === "not_sent");
  let sourceEntry = params.entry;
  let preparedBatch;
  if (prepareForReplay) {
    const replaceSourceEntry = (replacementEntry: LegacyQueuedDeliveryPreparation): boolean => {
      const replaced = replacePendingDeliveryQueueEntry({
        queueName: OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
        expectedEntry: sourceEntry,
        replacementEntry,
        stateDir: params.stateDir,
      });
      if (replaced) {
        sourceEntry = replacementEntry;
      }
      return replaced;
    };
    try {
      preparedBatch = await prepareOutboundPayloadBatch(preparationParams, {
        hookRunner: params.hookRunner,
        onBeforeFirstModifier: async () => {
          if (
            !replaceSourceEntry({
              ...sourceEntry,
              legacyPreparationState: "modifiers_started",
            })
          ) {
            throw new Error(`Legacy delivery ${params.entry.id} preparation ownership changed`);
          }
        },
      });
    } catch (error) {
      if (sourceEntry.legacyPreparationState === "modifiers_started") {
        await failInterruptedLegacyPreparation({
          entry: sourceEntry,
          log: params.log,
          stateDir: params.stateDir,
        });
      } else {
        replaceSourceEntry(releaseLegacyPreparationLease(sourceEntry));
      }
      throw error;
    }
  } else {
    preparedBatch = createUnavailablePreparedOutboundBatch(params.entry.payloads.length);
  }
  const acceptedPayloads = preparedOutboundPayloads(preparedBatch);
  const {
    payloads: _legacyPayloads,
    replyPayloadSendingHook: _legacyReplyHook,
    replyToId: _legacyReplyToId,
    replyToMode: _legacyReplyToMode,
    legacyPreparationState: _legacyPreparationState,
    legacyPreparationOwnerId: _legacyPreparationOwnerId,
    legacyPreparationLeaseExpiresAt: _legacyPreparationLeaseExpiresAt,
    ...retained
  } = params.entry;
  let canonicalRetained: typeof retained = retained;
  if (prepareForReplay && needsUnknownReconciliation) {
    const {
      availableAt: _availableAt,
      producerClaimId: _producerClaimId,
      platformSendAttemptId: _platformSendAttemptId,
      platformSendStartedAt: _platformSendStartedAt,
      effectiveReplyToId: _effectiveReplyToId,
      recoveryState: _recoveryState,
      ...resetAttempt
    } = retained;
    canonicalRetained = resetAttempt;
  }
  const checkpoint: QueuedDelivery = {
    ...canonicalRetained,
    retainOnFailure: true,
    preparedBatch: projectPreparedOutboundBatchForStorage(preparedBatch),
    renderedBatchPlan: createRenderedMessageBatchPlan(acceptedPayloads),
    ...(reply ? { reply } : {}),
    ...(!prepareForReplay && legacyUnknownSendReconciliation?.status === "sent"
      ? { legacyUnknownSendReconciliation }
      : {}),
    ...(!prepareForReplay ? { legacyPreparedContentUnavailable: true } : {}),
  };
  const result = movePendingDeliveryQueueEntryNamespace({
    sourceQueueName: OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
    destinationQueueName: OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
    expectedSourceEntry: sourceEntry,
    destinationEntry: checkpoint,
    stateDir: params.stateDir,
  });
  if (result !== "moved") {
    params.log.warn(`Legacy delivery ${params.entry.id} preparation deferred: ${result}`);
    return "skipped";
  }
  return "checkpointed";
}

async function failInterruptedLegacyPreparation(params: {
  entry: LegacyQueuedDeliveryPreparation;
  log: RecoveryLogger;
  stateDir?: string;
}): Promise<void> {
  const failed = terminalizePendingDeliveryQueueEntry({
    queueName: OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
    id: params.entry.id,
    entry: params.entry,
    stateDir: params.stateDir,
  });
  if (failed.status !== "terminalized") {
    params.log.warn(`Legacy delivery ${params.entry.id} preparation owner was already settled`);
    return;
  }
  if (params.entry.deliveryCompletion) {
    try {
      await settleDurableDelivery(
        params.entry.deliveryCompletion,
        { platformSendStarted: true },
        params.stateDir,
      );
    } catch (error) {
      params.log.warn(
        `Legacy delivery ${params.entry.id} interrupted preparation owner could not be marked unknown: ${String(error)}`,
      );
    }
  }
  await releaseSpoolArtifacts(
    collectEntrySpoolPaths(params.entry.payloads, params.stateDir),
    params.stateDir,
  );
}

function claimLegacyPreparation(params: {
  entry: LegacyQueuedDelivery;
  ownerId: string;
  stateDir?: string;
  source: "legacy" | "preparing";
}): LegacyQueuedDeliveryPreparation | null {
  const claimed = withLegacyPreparationLease(
    {
      ...params.entry,
      legacyPreparationState: "claimed",
    },
    params.ownerId,
  );
  const acquired =
    params.source === "preparing"
      ? replacePendingDeliveryQueueEntry({
          queueName: OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
          expectedEntry: params.entry,
          replacementEntry: claimed,
          stateDir: params.stateDir,
        })
      : movePendingDeliveryQueueEntryNamespace({
          sourceQueueName: LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
          destinationQueueName: OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
          expectedSourceEntry: params.entry,
          destinationEntry: claimed,
          retainSourceCompletionFence:
            params.entry.requiresProducerClaim === true ||
            params.entry.completionRetention !== undefined,
          stateDir: params.stateDir,
        }) === "moved";
  return acquired ? claimed : null;
}

async function finalizePreparedMigration(params: {
  entry: QueuedDelivery;
  cfg: OpenClawConfig;
  log: RecoveryLogger;
  stateDir?: string;
}): Promise<"moved" | "skipped"> {
  const acceptedPayloads = preparedOutboundPayloads(params.entry.preparedBatch);
  const stageForReplay = params.entry.legacyPreparedContentUnavailable !== true;
  let stagedPayloads = acceptedPayloads;
  let mediaStageId: string | undefined;
  let stagedArtifacts: string[] = [];
  if (stageForReplay) {
    const mediaParams = {
      ...params.entry,
      cfg: params.cfg,
      payloads: acceptedPayloads,
    };
    const staged = await stageQueuePayloadMedia({
      payloads: acceptedPayloads,
      forceDocument: params.entry.forceDocument,
      mediaAccess: resolveOutboundMediaAccessForSend(
        mediaParams,
        collectPayloadMediaSources(acceptedPayloads),
      ),
      maxBytes: resolveOutboundMediaMaxBytes({
        cfg: params.cfg,
        channel: params.entry.channel,
        accountId: params.entry.accountId,
      }),
      stateDir: params.stateDir,
    });
    if (staged.status !== "staged") {
      params.log.warn(
        `Legacy delivery ${params.entry.id} cannot be migrated: ${staged.reason} is not durable`,
      );
      return "skipped";
    }
    stagedPayloads = staged.payloads;
    mediaStageId = staged.mediaStageId;
    stagedArtifacts = staged.artifacts;
  }
  let stagedArtifactsTransferred = false;
  try {
    const queuedPreparedBatch = mapPreparedOutboundAcceptedPayloads(
      params.entry.preparedBatch,
      stagedPayloads,
    );
    const destination: QueuedDelivery = {
      ...params.entry,
      preparedBatch: queuedPreparedBatch,
      renderedBatchPlan:
        params.entry.renderedBatchPlan ?? createRenderedMessageBatchPlan(acceptedPayloads),
    };
    const result = movePendingDeliveryQueueEntryNamespace({
      sourceQueueName: OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
      destinationQueueName: OUTBOUND_DELIVERY_QUEUE_NAME,
      expectedSourceEntry: params.entry,
      destinationEntry: destination,
      ...(mediaStageId
        ? {
            stagingQueueName: DELIVERY_QUEUE_MEDIA_STAGING_QUEUE_NAME,
            stagingId: mediaStageId,
          }
        : {}),
      stateDir: params.stateDir,
    });
    if (result !== "moved") {
      params.log.warn(`Legacy delivery ${params.entry.id} migration deferred: ${result}`);
      return "skipped";
    }
    stagedArtifactsTransferred = true;
    if (stageForReplay) {
      await releaseSpoolArtifacts(
        collectEntrySpoolPaths(acceptedPayloads, params.stateDir),
        params.stateDir,
      );
    }
    return "moved";
  } finally {
    if (!stagedArtifactsTransferred) {
      await cancelDeliveryQueueMediaRetention(mediaStageId, params.stateDir);
      await releaseSpoolArtifacts(stagedArtifacts, params.stateDir);
    }
  }
}

type LegacyOutboundDeliveryMigrationResult = {
  moved: number;
  skipped: number;
  remaining: number;
};

export async function migrateLegacyPendingOutboundDeliveries(params: {
  cfg: OpenClawConfig;
  log: RecoveryLogger;
  stateDir?: string;
  hookRunner?: HookRunner;
}): Promise<LegacyOutboundDeliveryMigrationResult> {
  let moved = 0;
  let skipped = 0;
  const ownerId = randomUUID();
  const claimedPreparations: LegacyQueuedDeliveryPreparation[] = [];
  for (const entry of loadPendingLegacyDeliveryPreparations(params.stateDir)) {
    if (hasActiveLegacyPreparationLease(entry)) {
      skipped += 1;
      params.log.info(`Legacy delivery ${entry.id} preparation is leased by another owner`);
      continue;
    }
    if (entry.legacyPreparationState !== "claimed") {
      await failInterruptedLegacyPreparation({
        ...params,
        entry,
      });
      skipped += 1;
      continue;
    }
    if (
      (entry.recoveryState === "send_attempt_started" ||
        entry.recoveryState === "unknown_after_send") &&
      !isDeliveryRecoveryRetryEligible({ ...entry, availableAt: undefined }, Date.now()).eligible
    ) {
      skipped += 1;
      params.log.info(`Legacy delivery ${entry.id} lookup is not due yet`);
      continue;
    }
    const claimed = claimLegacyPreparation({
      entry,
      ownerId,
      stateDir: params.stateDir,
      source: "preparing",
    });
    if (!claimed) {
      skipped += 1;
      params.log.info(`Legacy delivery ${entry.id} preparation ownership changed`);
      continue;
    }
    claimedPreparations.push(claimed);
  }
  for (const entry of loadLegacyPendingDeliveries(params.stateDir)) {
    const claimed = claimLegacyPreparation({
      entry,
      ownerId,
      stateDir: params.stateDir,
      source: "legacy",
    });
    if (!claimed) {
      skipped += 1;
      params.log.warn(`Legacy delivery ${entry.id} could not acquire preparation ownership`);
      continue;
    }
    claimedPreparations.push(claimed);
  }
  for (const entry of claimedPreparations) {
    try {
      if ((await prepareLegacyEntryCheckpoint({ ...params, entry })) === "skipped") {
        skipped += 1;
      }
    } catch (error) {
      skipped += 1;
      params.log.warn(`Legacy delivery ${entry.id} migration failed: ${String(error)}`);
    }
  }
  for (const entry of loadPendingDeliveryMigrations(params.stateDir)) {
    try {
      if ((await finalizePreparedMigration({ ...params, entry })) === "moved") {
        moved += 1;
      } else {
        skipped += 1;
      }
    } catch (error) {
      skipped += 1;
      params.log.warn(`Prepared delivery ${entry.id} migration failed: ${String(error)}`);
    }
  }
  if (moved > 0 || skipped > 0) {
    params.log.info(`Legacy delivery migration settled moved=${moved} skipped=${skipped}`);
  }
  const remaining = countPendingDeliveryQueueEntriesForMaintenance(
    [
      OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
      LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
      OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
    ],
    params.stateDir,
  );
  return { moved, skipped, remaining };
}
