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
    for (const id of await loadHeldDeliveryIdsOwingAudit(params.stateDir, context)) {
      await (params.withClaim ? params.withClaim(id, () => finish(id)) : finish(id));
    }
  } catch (error) {
    warn(error);
  }
}
