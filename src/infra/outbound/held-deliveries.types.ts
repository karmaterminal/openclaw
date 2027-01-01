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
