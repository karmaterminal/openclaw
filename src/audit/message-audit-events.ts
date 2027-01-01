import { resolveGlobalSet } from "../shared/global-singleton.js";
import { registerListener } from "../shared/listeners.js";
import type { MessageAuditEventInput } from "./audit-event-types.js";

type TrustedMessageAuditEventVariant<Event> = Event extends MessageAuditEventInput
  ? Omit<Event, "sourceId" | "sourceSequence"> & {
      sourceId?: string;
    }
  : never;

export type TrustedMessageAuditEvent = TrustedMessageAuditEventVariant<MessageAuditEventInput>;

/** `onSettled` runs once the event is stored, or when policy says it is not to be stored. */
type MessageAuditListener = (event: TrustedMessageAuditEvent, onSettled?: () => void) => void;

const listeners = resolveGlobalSet<MessageAuditListener>(
  Symbol.for("openclaw.messageAuditListeners"),
  "close-and-restart",
);

export function emitTrustedMessageAuditEvent(
  event: TrustedMessageAuditEvent,
  onSettled?: () => void,
): void {
  for (const listener of listeners) {
    try {
      listener(event, onSettled);
    } catch {}
  }
}

export function onTrustedMessageAuditEvent(listener: MessageAuditListener): () => void {
  return registerListener(listeners, listener);
}

export function hasTrustedMessageAuditListeners(): boolean {
  return listeners.size > 0;
}
