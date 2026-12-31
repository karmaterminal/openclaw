// Which delegate claims this process is working on right now, and which it dropped before any spawn.
// Custody alone cannot tell: a claim is `running` from its commit until its dispatch settles it.

/** Whether the spawn owner may already have been called for the claim. */
const liveClaims = new Map<string, { spawnMayHaveStarted: boolean }>();
/** Claims whose dispatch failed first. Nothing was spawned for them, so they may be claimed again. */
const unspawnedClaims = new Set<string>();

export type DelegateClaimHold = {
  /**
   * Called before the claim is written: its answer may be lost. False while another dispatch of
   * this process holds the record, which is then that dispatch's to settle.
   */
  claiming: (recordId: string) => boolean;
  /** The claim went to someone else, or the record moved on. */
  notClaimed: (recordId: string) => void;
  /** A claim another dispatch left behind; nothing is known about its spawn. False as above. */
  resolving: (recordId: string) => boolean;
  spawning: (recordId: string) => void;
  /** The dispatch goes on without the claim, which a recovery then settles. */
  leaveForRecovery: (recordId: string | undefined) => void;
  leftForRecovery: () => boolean;
  holdsAny: () => boolean;
  /** Every claim has its outcome. */
  settle: () => void;
  /** The dispatch failed: what it never tried to spawn may run again. */
  abandon: () => void;
};

export function holdDelegateClaims(): DelegateClaimHold {
  const own = new Set<string>();
  const left = new Set<string>();
  const hold = (recordId: string, spawnMayHaveStarted: boolean): boolean => {
    if (!own.has(recordId) && liveClaims.has(recordId)) {
      return false;
    }
    own.add(recordId);
    liveClaims.set(recordId, { spawnMayHaveStarted });
    unspawnedClaims.delete(recordId);
    return true;
  };
  const letGo = (keepUnspawned: boolean) => {
    for (const recordId of own) {
      if (
        (keepUnspawned || left.has(recordId)) &&
        liveClaims.get(recordId)?.spawnMayHaveStarted === false
      ) {
        unspawnedClaims.add(recordId);
      }
      liveClaims.delete(recordId);
    }
    own.clear();
    left.clear();
  };
  return {
    claiming: (recordId) => hold(recordId, false),
    notClaimed: (recordId) => {
      if (own.delete(recordId)) {
        liveClaims.delete(recordId);
      }
    },
    resolving: (recordId) => hold(recordId, true),
    spawning: (recordId) => {
      hold(recordId, true);
    },
    leaveForRecovery: (recordId) => {
      if (recordId) {
        left.add(recordId);
      }
    },
    leftForRecovery: () => left.size > 0,
    holdsAny: () => own.size > 0,
    settle: () => letGo(false),
    abandon: () => letGo(true),
  };
}

export function isDelegateClaimLive(recordId: string): boolean {
  return liveClaims.has(recordId);
}

export function isDelegateClaimUnspawned(recordId: string): boolean {
  return unspawnedClaims.has(recordId);
}

export function forgetUnspawnedDelegateClaim(recordId: string): void {
  unspawnedClaims.delete(recordId);
}

export function resetDelegateClaimHoldsForTests(): void {
  liveClaims.clear();
  unspawnedClaims.clear();
}
