import { isAuditLedgerEnabled, resolveAuditMessageMode } from "../../audit/audit-config.js";
import { hasTrustedMessageAuditListeners } from "../../audit/message-audit-events.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { DeliveryQueueStateContext } from "../delivery-queue-sqlite.js";
import { executeDeliveryQueueOperation } from "../delivery-queue-worker-store.js";
import { formatErrorMessage } from "../errors.js";
import type { IndexedOutboundAuditTerminal } from "./deliver-types.js";
import { markDurableDeliveryQueued, settleDurableDelivery } from "./delivery-completion.js";
import { loadHeldDeliveryIdsOwing } from "./delivery-queue-storage.js";
import type {
  DurableDeliveryCompletion,
  LegacyQueuedDelivery,
  QueuedDelivery,
} from "./delivery-queue-types.js";
import { emitOutboundAuditTerminals, uniformOutboundAuditTerminals } from "./outbound-audit.js";

type AuditedDelivery = QueuedDelivery | LegacyQueuedDelivery;

const heldPayloadCount = (entry: AuditedDelivery) =>
  "preparedBatch" in entry ? entry.preparedBatch.sourcePayloadCount : entry.payloads.length;

/** One terminal per source payload: recorded ones first, and `sent` wherever a part is confirmed. */
export function queuedFailureAuditTerminals(
  entry: AuditedDelivery,
  outcome: "failed" | "unknown",
  recorded?: readonly IndexedOutboundAuditTerminal[],
): IndexedOutboundAuditTerminal[] {
  const terminals =
    recorded ??
    uniformOutboundAuditTerminals(heldPayloadCount(entry), { outcome, failureStage: "queue" });
  return terminals.map((terminal) => {
    const ids = entry.confirmedPayloadIds?.[terminal.payloadIndex];
    return ids?.length
      ? {
          payloadIndex: terminal.payloadIndex,
          terminal: {
            outcome: "sent" as const,
            results: ids.map((messageId) => ({ channel: entry.channel, messageId })),
          },
        }
      : terminal;
  });
}

/**
 * Emits the audit that recorded holds still owe. Each row keeps its mark until every event is
 * stored, so a crash, a full queue or a failed write leaves it for the next recovery run. Events
 * already stored by then are ignored by their source id.
 */
export async function emitHeldDeliveryAudits(
  params: {
    cfg: OpenClawConfig;
    log: { warn(message: string): void };
    stateDir?: string;
    id?: string;
    withClaim?: (id: string, run: () => Promise<void>) => Promise<unknown>;
  },
  context?: DeliveryQueueStateContext,
): Promise<void> {
  const listening = hasTrustedMessageAuditListeners();
  if (
    !listening &&
    isAuditLedgerEnabled(params.cfg) &&
    resolveAuditMessageMode(params.cfg) !== "off"
  ) {
    // Audit is on, but this process does not record it. The Gateway's recovery will.
    return;
  }
  const warn = (error: unknown) =>
    params.log.warn(`Held delivery audit stays pending: ${formatErrorMessage(error)}`);
  const finish = async (id: string) => {
    const owing = await executeDeliveryQueueOperation(context, params.stateDir, {
      type: "deliveryQueue.heldOwing",
      input: { owing: "unresolvedAudit", id },
    });
    for (const { queueName, entryJson } of owing) {
      // SAFETY: The query reads only held rows of the outbound and legacy preparation queues.
      const entry = JSON.parse(entryJson) as AuditedDelivery;
      const { unresolvedAudit: owed, ...settled } = entry;
      // An owner not told yet may still answer that the delivery arrived.
      if (!owed || entry.unresolvedOwner) {
        continue;
      }
      const clearMark = async () => {
        await executeDeliveryQueueOperation(context, params.stateDir, {
          type: "deliveryQueue.replaceHeldEntry",
          input: {
            queueName,
            id: entry.id,
            expectedEntryJson: entryJson,
            entryJson: JSON.stringify(settled),
          },
        });
      };
      const terminals = queuedFailureAuditTerminals(entry, "unknown", owed.terminals);
      const waiting = new Set(terminals.map((terminal) => terminal.payloadIndex));
      if (!listening || waiting.size === 0) {
        await clearMark();
        continue;
      }
      emitOutboundAuditTerminals({
        context: entry,
        terminals,
        startedAt: entry.enqueuedAt,
        queueId: entry.id,
        onSettled: (payloadIndex) => {
          if (waiting.delete(payloadIndex) && waiting.size === 0) {
            void clearMark().catch(warn);
          }
        },
      });
    }
  };
  try {
    if (params.id !== undefined) {
      await finish(params.id);
      return;
    }
    for (const id of await loadHeldDeliveryIdsOwing("unresolvedAudit", params.stateDir, context)) {
      await (params.withClaim ? params.withClaim(id, () => finish(id)) : finish(id));
    }
  } catch (error) {
    warn(error);
  }
}

/** A result that the owner already has stays; only an open one takes the row's. */
async function tellOwner(
  completion: DurableDeliveryCompletion,
  entry: AuditedDelivery,
  owed: "unknown" | "failed",
  stateDir: string | undefined,
  context: DeliveryQueueStateContext,
) {
  const settle = (evidence: Parameters<typeof settleDurableDelivery>[1]) =>
    settleDurableDelivery(completion, evidence, stateDir, context);
  const failed = { rejectionError: entry.lastError ?? "delivery failed before any send" };
  if (owed === "failed") {
    const open = await markDurableDeliveryQueued(
      completion,
      entry.id,
      "prepared",
      stateDir,
      context,
    );
    if (open.state === "prepared" || open.state === "queued") {
      return settle(failed);
    }
  }
  const current = await settle({ platformSendStarted: true });
  // The owner may have stored this failure just before a stop that lost the line for its session.
  return owed === "failed" && current.state === "suppressed" ? settle(failed) : current;
}

/**
 * Tells session owners about the rows that Doctor held while their databases were closed. Only the
 * Gateway's startup recovery calls it. The mark is cleared after the owner's update is stored, so a
 * stop in between tells the owner again; a result it already has is never replaced.
 */
export async function tellHeldDeliveryOwners(
  params: {
    log: { warn(message: string): void };
    stateDir?: string;
    shouldContinue?: () => boolean;
    withClaim: (id: string, run: () => Promise<void>) => Promise<unknown>;
  },
  context: DeliveryQueueStateContext,
): Promise<void> {
  const { stateDir } = params;
  const tell = async (id: string) => {
    const owing = await executeDeliveryQueueOperation(context, stateDir, {
      type: "deliveryQueue.heldOwing",
      input: { owing: "unresolvedOwner", id },
    });
    for (const { queueName, entryJson } of owing) {
      // SAFETY: The query reads only held rows of the outbound and legacy preparation queues.
      const entry = JSON.parse(entryJson) as AuditedDelivery;
      const { unresolvedOwner: owed, ...told } = entry;
      const completion = entry.deliveryCompletion;
      if (!owed) {
        continue;
      }
      if (completion) {
        const current = await tellOwner(completion, entry, owed, stateDir, context);
        if (current.state === "delivered") {
          const messageId = current.platformMessageId;
          const completed = await executeDeliveryQueueOperation(context, stateDir, {
            type: "deliveryQueue.completeHeld",
            input: { queueName, id, expectedEntryJson: entryJson },
          });
          if (completed) {
            emitOutboundAuditTerminals({
              context: entry,
              terminals: queuedFailureAuditTerminals(
                entry,
                "unknown",
                uniformOutboundAuditTerminals(heldPayloadCount(entry), {
                  outcome: "sent",
                  results: messageId ? [{ channel: entry.channel, messageId }] : [],
                }),
              ),
              startedAt: entry.enqueuedAt,
              queueId: id,
            });
          }
          continue;
        }
      }
      await executeDeliveryQueueOperation(context, stateDir, {
        type: "deliveryQueue.replaceHeldEntry",
        input: {
          queueName,
          id,
          expectedEntryJson: entryJson,
          entryJson: JSON.stringify(told),
        },
      });
    }
  };
  const warn = (error: unknown) =>
    params.log.warn(`Held delivery owner stays to be told: ${formatErrorMessage(error)}`);
  try {
    for (const id of await loadHeldDeliveryIdsOwing("unresolvedOwner", stateDir, context)) {
      if (params.shouldContinue?.() === false) {
        return;
      }
      await params.withClaim(id, () => tell(id)).catch(warn);
    }
  } catch (error) {
    warn(error);
  }
}
