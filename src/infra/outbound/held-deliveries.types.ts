import type { HeldDeliveryClosure } from "./held-delivery-record.js";

export type HeldDeliveryBacklog = { count: number; oldestQueuedAt?: number };

/** What an operator may see of a held delivery: never its text or its recipient. */
export type HeldDelivery = {
  id: string;
  queue: string;
  channel?: string;
  accountId?: string;
  agentId?: string;
  sessionKey?: string;
  queuedAt: number;
  heldAt?: number;
  /** A fixed label. The recorded error can repeat the message, so it stays in the store. */
  reason: string;
  attempts: number;
  payloadCount?: number;
  attachmentCount?: number;
};

/** A PostgreSQL store also has a local anchor file; a copied anchor still names the same schema. */
export type HeldDeliveryStore =
  | { engine: "sqlite"; path: string }
  | { engine: "postgres"; path: string; schema: string };

export type HeldDeliveryListItem = {
  id: string;
  queue: string;
  channel?: string;
  accountId?: string;
  queuedAt: number;
  heldAt?: number;
  reason: string;
  payloadCount?: number;
  attachmentCount?: number;
};

export type HeldDeliveryInventory = {
  total: number;
  oldestHeldAt?: number;
  deliveries: HeldDeliveryListItem[];
  mediaSources: string[];
};

export type HeldDeliveryPart = {
  index: number;
  text?: string;
  media: string[];
  otherFields: string[];
  messageIds?: string[];
};

export type HeldDeliveryDetail = {
  id: string;
  queue: string;
  status: "held" | "closed";
  revision: string;
  channel?: string;
  accountId?: string;
  target?: string;
  threadId?: string;
  agentId?: string;
  sessionKey?: string;
  queuedAt: number;
  heldAt?: number;
  reason: string;
  lastError?: string;
  attempts: number;
  lastAttemptAt?: number;
  sendStartedAt?: number;
  owing?: "audit" | "owner";
  parts?: HeldDeliveryPart[];
  legacyReceipt?: { messageId?: string; receipt?: unknown };
  closure?: HeldDeliveryClosure;
  resend?: { queue: string; id: string; status?: string };
};
