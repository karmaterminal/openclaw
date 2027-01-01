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
  reason?: string;
  attempts: number;
  payloadCount?: number;
  attachmentCount?: number;
};
