/**
 * The person whose authority an owner-bound delegate was accepted on, for as long as this process
 * lives. The handle is never saved: after a restart nothing here answers for the record, and the
 * delegate is refused instead of starting as ordinary work.
 */
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import type { QueuedOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.codec.js";

export type LiveDelegateAuthority = {
  signal: AdmittedRunOperatorAuthority["signal"];
  /** The command owner to look up again at the start: removing one from the config ends no signal. */
  owner?: QueuedOperatorRecoverySource;
  release?: () => void;
};

const live = new Map<string, LiveDelegateAuthority>();

/** Held before the record is committed, so no dispatch can read the record without it. */
export function retainLiveDelegateAuthority(
  recordId: string,
  authority: LiveDelegateAuthority,
): void {
  if (live.has(recordId)) {
    throw new Error(`delegate ${recordId} already holds an authority`);
  }
  live.set(recordId, authority);
}

export function isLiveDelegateAuthorityHeld(recordId: string | undefined): boolean {
  const held = recordId === undefined ? undefined : live.get(recordId);
  return held !== undefined && held.signal?.aborted !== true;
}

export function readLiveDelegateOwner(
  recordId: string | undefined,
): QueuedOperatorRecoverySource | undefined {
  return recordId === undefined ? undefined : live.get(recordId)?.owner;
}

/** Hand the authority to the record that replaces this one. */
export function moveLiveDelegateAuthority(fromRecordId: string, toRecordId: string): void {
  const held = live.get(fromRecordId);
  if (held && fromRecordId !== toRecordId) {
    retainLiveDelegateAuthority(toRecordId, held);
    live.delete(fromRecordId);
  }
}

export function releaseLiveDelegateAuthority(recordId: string): void {
  const held = live.get(recordId);
  live.delete(recordId);
  held?.release?.();
}

export function resetLiveDelegateAuthoritiesForTests(): void {
  for (const recordId of live.keys()) {
    releaseLiveDelegateAuthority(recordId);
  }
}
