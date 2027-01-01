import type { Selectable } from "kysely";
import type { ChannelIngressEvents } from "../../state/openclaw-state-db.generated.js";

export type ChannelIngressRecovery = {
  phase: "preparing" | "waiting";
  needsIsolation: boolean;
  attemptIsolated: boolean;
  started: "never" | "unknown";
  delayedReplay: boolean;
};

export type ChannelIngressQueueRecord<TPayload, TMetadata = unknown> = ChannelIngressScope & {
  id: string;
  payload: TPayload;
  metadata?: TMetadata;
  receivedAt: number;
  updatedAt: number;
  laneKey?: string;
  attempts: number;
  lastAttemptAt?: number;
  lastError?: string;
  recovery?: ChannelIngressRecovery;
};

export type ChannelIngressQueueClaim<TPayload, TMetadata = unknown> = ChannelIngressQueueRecord<
  TPayload,
  TMetadata
> & {
  claim: {
    token: string;
    ownerId: string;
    claimedAt: number;
  };
};

export type ChannelIngressQueueClaimRef = {
  id: string;
  claim: {
    token: string;
  };
};

export type ChannelIngressQueueCorruptClaim = ChannelIngressScope & {
  id: string;
  laneKey?: string;
  reason: "corrupt_payload";
  claim: ChannelIngressQueueClaim<unknown>["claim"];
};

export type ChannelIngressQueueCompletedRecord<TCompletedMetadata = unknown> =
  ChannelIngressScope & {
    id: string;
    completedAt: number;
    metadata?: TCompletedMetadata;
  };

export type ChannelIngressQueuePruneOptions = {
  pendingTtlMs?: number;
  completedTtlMs?: number;
  failedTtlMs?: number;
  pendingMaxEntries?: number;
  completedMaxEntries?: number;
  failedMaxEntries?: number;
  protectIds?: Iterable<string>;
  now?: number;
};

type ChannelIngressQueueFailedRecord = ChannelIngressScope & {
  id: string;
  failedAt: number;
  reason: string;
  message?: string;
  recovery?: ChannelIngressRecovery;
};

export type ChannelIngressQueueDeadLetterRecord<
  TPayload = unknown,
  TMetadata = unknown,
> = ChannelIngressQueueFailedRecord & {
  payload?: TPayload;
  metadata?: TMetadata;
  receivedAt: number;
  updatedAt: number;
  laneKey?: string;
  attempts: number;
  lastAttemptAt?: number;
};

type ChannelIngressQueueEnqueueResult<TPayload, TMetadata, TCompletedMetadata> =
  | {
      kind: "accepted";
      duplicate: false;
      record: ChannelIngressQueueRecord<TPayload, TMetadata>;
    }
  | {
      kind: "pending";
      duplicate: true;
      record: ChannelIngressQueueRecord<TPayload, TMetadata>;
    }
  | {
      kind: "claimed";
      duplicate: true;
      record: ChannelIngressQueueClaim<TPayload, TMetadata>;
    }
  | {
      kind: "completed";
      duplicate: true;
      record: ChannelIngressQueueCompletedRecord<TCompletedMetadata>;
    }
  | {
      kind: "failed";
      duplicate: true;
      record: ChannelIngressQueueFailedRecord;
    };

type ChannelIngressQueueInput<TPayload, TMetadata> = {
  id: string;
  payload: TPayload;
  metadata?: TMetadata;
  receivedAt?: number;
  laneKey?: string;
};

export type ChannelIngressQueue<TPayload, TMetadata = unknown, TCompletedMetadata = unknown> = {
  enqueueBatch?(
    events: ReadonlyArray<ChannelIngressQueueInput<TPayload, TMetadata>>,
  ): Promise<Array<ChannelIngressQueueEnqueueResult<TPayload, TMetadata, TCompletedMetadata>>>;
  enqueueBatchAuthorized?(
    events: ReadonlyArray<ChannelIngressQueueInput<TPayload, TMetadata>>,
    options: { assertCurrent: () => void },
  ): Promise<Array<ChannelIngressQueueEnqueueResult<TPayload, TMetadata, TCompletedMetadata>>>;
  enqueueAndClaim?(
    id: string,
    payload: TPayload,
    options: {
      ownerId: string;
      metadata?: TMetadata;
      receivedAt?: number;
      laneKey?: string;
    },
  ): Promise<{
    result: ChannelIngressQueueEnqueueResult<TPayload, TMetadata, TCompletedMetadata>;
    freshClaim?: ChannelIngressQueueClaim<TPayload, TMetadata>;
  }>;
  enqueue(
    id: string,
    payload: TPayload,
    options?: {
      metadata?: TMetadata;
      receivedAt?: number;
      laneKey?: string;
    },
  ): Promise<ChannelIngressQueueEnqueueResult<TPayload, TMetadata, TCompletedMetadata>>;
  enqueueAuthorized?: (
    id: string,
    payload: TPayload,
    options: {
      metadata?: TMetadata;
      receivedAt?: number;
      laneKey?: string;
      assertCurrent: () => void;
    },
  ) => Promise<ChannelIngressQueueEnqueueResult<TPayload, TMetadata, TCompletedMetadata>>;
  listPending(options?: {
    limit?: number | "all";
    orderBy?: "received" | "id";
  }): Promise<Array<ChannelIngressQueueRecord<TPayload, TMetadata>>>;
  listClaims(): Promise<Array<ChannelIngressQueueClaim<TPayload, TMetadata>>>;
  listUnsettled?(options?: {
    orderBy?: "received" | "id";
    laneKey?: string;
    laneKeyAliases?: readonly string[];
    laneKeyPrefixes?: readonly string[];
  }): Promise<{
    pending: Array<ChannelIngressQueueRecord<TPayload, TMetadata>>;
    claims: Array<ChannelIngressQueueClaim<TPayload, TMetadata>>;
  }>;
  listFailed?(options?: {
    limit?: number | "all";
  }): Promise<Array<ChannelIngressQueueDeadLetterRecord<TPayload, TMetadata>>>;
  claimNext(options?: {
    ownerId?: string;
    isolated?: boolean;
    blockedLaneKeys?: Iterable<string>;
    staleMs?: number;
    orderBy?: "received" | "id";
    scanLimit?: number;
    candidateIds?: Iterable<string>;
    deriveLaneKey?: (record: ChannelIngressQueueRecord<TPayload, TMetadata>) => string | undefined;
    reconcileStoredLaneKey?: (
      record: ChannelIngressQueueRecord<TPayload, TMetadata>,
      storedLaneKey: string,
      derivedLaneKey: string,
    ) => boolean;
  }): Promise<ChannelIngressQueueClaim<TPayload, TMetadata> | null>;
  claim(
    id: string,
    options?: { ownerId?: string; laneKey?: string; isolated?: boolean },
  ): Promise<ChannelIngressQueueClaim<TPayload, TMetadata> | null>;
  markWaiting?(claim: ChannelIngressQueueClaimRef): Promise<boolean>;
  /**
   * Safe to repeat for the same claim. Until `markWaiting` runs again, a repeat can lower
   * `isolated` to false but cannot raise it, because the attempt may already have overlapped.
   */
  markPreparing?(
    claim: ChannelIngressQueueClaimRef,
    options: { isolated: boolean },
  ): Promise<boolean>;
  yieldClaim?(claim: ChannelIngressQueueClaimRef): Promise<boolean>;
  /** `neverStarted` discards what this claim recorded about having started. */
  holdForReview?(
    idOrClaim: string | ChannelIngressQueueClaimRef,
    options?: { neverStarted?: boolean },
  ): Promise<boolean>;
  refreshClaim?(
    claim: ChannelIngressQueueClaimRef,
    options?: { refreshedAt?: number; metadata?: TMetadata },
  ): Promise<boolean>;
  complete(
    idOrClaim: string | ChannelIngressQueueClaimRef,
    options?: { metadata?: TCompletedMetadata; completedAt?: number },
  ): Promise<boolean>;
  release(
    idOrClaim: string | ChannelIngressQueueClaimRef,
    options?: {
      lastError?: string;
      releasedAt?: number;
      recordAttempt?: boolean;
      /** The claim ended before its turn could start, so any crash marker stays. */
      neverStarted?: boolean;
    },
  ): Promise<boolean>;
  fail(
    idOrClaim: string | ChannelIngressQueueClaimRef,
    options: {
      reason: string;
      message?: string;
      failedAt?: number;
      omitMetadataKeys?: readonly string[];
    },
  ): Promise<boolean>;
  resubmit?(
    id: string,
    options?: { resubmittedAt?: number },
  ): Promise<
    | {
        kind: "resubmitted";
        record: ChannelIngressQueueRecord<TPayload, TMetadata>;
        previous: ChannelIngressQueueDeadLetterRecord<TPayload, TMetadata>;
      }
    | { kind: "not-found" }
    | {
        kind: "completed";
        record: ChannelIngressQueueCompletedRecord<TCompletedMetadata>;
      }
    | { kind: "active"; status: "pending" | "claimed" }
    | {
        kind: "unrecoverable";
        record: ChannelIngressQueueDeadLetterRecord<TPayload, TMetadata>;
      }
  >;
  delete(
    idOrClaim:
      | string
      | ChannelIngressQueueRecord<TPayload, TMetadata>
      | ChannelIngressQueueClaimRef,
  ): Promise<boolean>;
  recoverStaleClaims(options?: {
    staleMs?: number;
    now?: number;
    omitMetadataKeysOnFailure?: readonly string[];
    shouldRecover?: (
      claim: ChannelIngressQueueClaim<TPayload, TMetadata>,
    ) => boolean | Promise<boolean>;
    recordAbandonedAttempt?: (claim: ChannelIngressQueueClaim<TPayload, TMetadata>) => boolean;
    shouldRecoverCorrupt?: (claim: ChannelIngressQueueCorruptClaim) => boolean | Promise<boolean>;
  }): Promise<number>;
  prune(options?: ChannelIngressQueuePruneOptions): Promise<number>;
  purge?(options?: { signal?: AbortSignal }): Promise<number>;
};

export type CreateChannelIngressQueueOptions = {
  channelId: string;
  accountId?: string;
  stateDir?: string;
  now?: () => number;
  access?: "read-write" | "read-only";
};

export type ChannelIngressRow = Selectable<ChannelIngressEvents> & {
  recovery?: ChannelIngressRecovery;
};
export type ChannelIngressScope = { channelId: string; accountId: string; queueName: string };

export type ChannelIngressListInput = {
  queueName: string;
  status: "pending" | "claimed" | "failed" | "unsettled";
  limit?: number | "all";
  orderBy?: "received" | "id";
  laneKey?: string;
  laneKeyAliases?: readonly string[];
  laneKeyPrefixes?: readonly string[];
};
export type ChannelIngressClaimRequest = {
  queueName: string;
  candidateIds?: string[];
  blockedLaneKeys: string[];
  deriveLaneKey: boolean;
  scanLimit?: number;
  orderBy?: "received" | "id";
};
export type ChannelIngressClaimSnapshot = {
  pending: ChannelIngressRow[];
  claimed: ChannelIngressRow[];
};

export type ChannelIngressClaimSelection = {
  corruptIds: string[];
  selected?: { id: string; laneKey?: string };
};
