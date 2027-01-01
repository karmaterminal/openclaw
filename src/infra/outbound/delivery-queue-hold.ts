import { isAuditLedgerEnabled, resolveAuditMessageMode } from "../../audit/audit-config.js";
import { hasTrustedMessageAuditListeners } from "../../audit/message-audit-events.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { DeliveryQueueStateContext } from "../delivery-queue-sqlite.js";
import { executeDeliveryQueueOperation } from "../delivery-queue-worker-store.js";
import { formatErrorMessage } from "../errors.js";
import type { IndexedOutboundAuditTerminal } from "./deliver-types.js";
import { loadHeldDeliveryIdsOwingAudit } from "./delivery-queue-storage.js";
import type { LegacyQueuedDelivery, QueuedDelivery } from "./delivery-queue-types.js";
import { emitOutboundAuditTerminals, uniformOutboundAuditTerminals } from "./outbound-audit.js";

type AuditedDelivery = QueuedDelivery | LegacyQueuedDelivery;

/** One terminal per source payload: recorded ones first, and `sent` wherever a part is confirmed. */
export function queuedFailureAuditTerminals(
  entry: AuditedDelivery,
  outcome: "failed" | "unknown",
  recorded?: readonly IndexedOutboundAuditTerminal[],
): IndexedOutboundAuditTerminal[] {
  const payloadCount =
    "preparedBatch" in entry ? entry.preparedBatch.sourcePayloadCount : entry.payloads.length;
  const terminals =
    recorded ?? uniformOutboundAuditTerminals(payloadCount, { outcome, failureStage: "queue" });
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
 * Emits the audit that recorded holds still owe, then clears the mark on the row.
 *
 * The mark commits with the hold, so a crash before the emit is caught up by the next recovery.
 * A crash between emit and clear emits again under the same source id, which the audit store
 * ignores. This is not exactly-once: the audit writer batches in memory without a receipt, so a
 * crash after the clear but before its flush still loses the event, like any other audit event.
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
  const finish = async (id: string) => {
    const owing = await executeDeliveryQueueOperation(context, params.stateDir, {
      type: "deliveryQueue.heldOwingAudit",
      input: { id },
    });
    for (const { queueName, entryJson } of owing) {
      // SAFETY: The query reads only held rows of the outbound and legacy preparation queues.
      const entry = JSON.parse(entryJson) as AuditedDelivery;
      const { unresolvedAudit: owed, ...settled } = entry;
      if (!owed) {
        continue;
      }
      emitOutboundAuditTerminals({
        context: entry,
        terminals: () => queuedFailureAuditTerminals(entry, "unknown", owed.terminals),
        startedAt: entry.enqueuedAt,
        queueId: entry.id,
      });
      await executeDeliveryQueueOperation(context, params.stateDir, {
        type: "deliveryQueue.replaceHeldEntry",
        input: {
          queueName,
          id: entry.id,
          expectedEntryJson: entryJson,
          entryJson: JSON.stringify(settled),
        },
      });
    }
  };
  try {
    if (params.id !== undefined) {
      await finish(params.id);
      return;
    }
    for (const id of await loadHeldDeliveryIdsOwingAudit(params.stateDir, context)) {
      await (params.withClaim ? params.withClaim(id, () => finish(id)) : finish(id));
    }
  } catch (error) {
    params.log.warn(`Held delivery audit stays pending: ${formatErrorMessage(error)}`);
  }
}
