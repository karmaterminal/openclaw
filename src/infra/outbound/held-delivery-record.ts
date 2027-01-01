import { createHash } from "node:crypto";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";

export const HELD_DELIVERY_CLOSED_STATUS = "closed";

type ClosureBase = { at: number; by: string; revision: string };
type EndedClosure =
  | (ClosureBase & { kind: "closed"; note: string })
  | (ClosureBase & { kind: "resent"; resendQueue: string; resendId: string });
export type HeldDeliveryClosure =
  | EndedClosure
  | (ClosureBase & { kind: "deleted"; previous?: EndedClosure });

export type HeldDeliveryRow = {
  queue_name: string;
  id: string;
  status: string;
  entry_json: string;
  retry_count: unknown;
  last_attempt_at: unknown;
  last_error: string | null;
  platform_send_started_at: unknown;
  recovery_state: string | null;
  enqueued_at: unknown;
  updated_at: unknown;
  channel: string | null;
  account_id: string | null;
  target: string | null;
  session_key: string | null;
};

export const HELD_DELIVERY_ROW_COLUMNS = [
  "queue_name",
  "id",
  "status",
  "entry_json",
  "retry_count",
  "last_attempt_at",
  "last_error",
  "platform_send_started_at",
  "recovery_state",
  "enqueued_at",
  "updated_at",
  "channel",
  "account_id",
  "target",
  "session_key",
] as const;

export function heldRowNumber(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function heldDeliveryRevision(row: HeldDeliveryRow): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        row.queue_name,
        row.id,
        row.status,
        row.entry_json,
        heldRowNumber(row.retry_count),
        heldRowNumber(row.last_attempt_at),
        row.last_error,
        heldRowNumber(row.platform_send_started_at),
        row.recovery_state,
        heldRowNumber(row.updated_at),
      ]),
    )
    .digest("hex")
    .slice(0, 16);
}

export function heldDeliveryResendId(queueName: string, id: string): string {
  const hex = createHash("sha256")
    .update(`openclaw.held-delivery.resend.v1\u0000${queueName}\u0000${id}`)
    .digest("hex");
  const variant = ((Number.parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function parseHeldDeliveryEntry(json: string): Record<string, unknown> {
  try {
    return asNullableRecord(JSON.parse(json)) ?? {};
  } catch {
    return {};
  }
}

function readEndedClosure(value: Record<string, unknown>, base: ClosureBase) {
  if (value.kind === "closed" && typeof value.note === "string") {
    return { kind: "closed" as const, ...base, note: value.note };
  }
  return value.kind === "resent" &&
    typeof value.resendQueue === "string" &&
    typeof value.resendId === "string"
    ? {
        kind: "resent" as const,
        ...base,
        resendQueue: value.resendQueue,
        resendId: value.resendId,
      }
    : undefined;
}

function readClosureBase(value: Record<string, unknown> | null): ClosureBase | undefined {
  return value &&
    typeof value.at === "number" &&
    typeof value.by === "string" &&
    typeof value.revision === "string"
    ? { at: value.at, by: value.by, revision: value.revision }
    : undefined;
}

export function readHeldDeliveryClosure(
  entry: Record<string, unknown>,
): HeldDeliveryClosure | undefined {
  const value = asNullableRecord(entry.heldClosure);
  const base = readClosureBase(value);
  if (!value || !base) {
    return undefined;
  }
  if (value.kind !== "deleted") {
    return readEndedClosure(value, base);
  }
  const earlier = asNullableRecord(value.previous);
  const earlierBase = readClosureBase(earlier);
  const previous = earlier && earlierBase ? readEndedClosure(earlier, earlierBase) : undefined;
  return { kind: "deleted", ...base, ...(previous ? { previous } : {}) };
}

export function heldDeliveryOwesRecord(entry: Record<string, unknown>): boolean {
  return entry.unresolvedAudit !== undefined || entry.unresolvedOwner !== undefined;
}

export function readHeldDeliveryPayloads(
  entry: Record<string, unknown>,
): Record<string, unknown>[] | undefined {
  const batch = asNullableRecord(entry.preparedBatch);
  const payloads = Array.isArray(batch?.entries)
    ? batch.entries.flatMap((item) => {
        const prepared = asNullableRecord(item);
        return prepared?.status === "accepted" ? [prepared.payload] : [];
      })
    : entry.payloads;
  return Array.isArray(payloads)
    ? payloads.map((payload) => asNullableRecord(payload) ?? {})
    : undefined;
}
