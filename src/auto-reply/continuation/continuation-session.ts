import { captureMemoryExactSessionReader } from "../../config/sessions/session-accessor.memory-exact-read.js";
import { retainPreparedSessionGenerationFacts } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { projectSessionSharingEntry } from "../../config/sessions/session-accessor.sqlite-entry-cache.types.js";
import { resolveSqliteSessionKey } from "../../config/sessions/session-accessor.sqlite-scope-helpers.js";
import {
  readSessionEntryReadOnlyInWorker,
  withSessionEntryReadOnlyInWorker,
} from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../config/sessions/types.js";

type ContinuationSessionScope = Readonly<{
  agentId: string;
  sessionKey: string;
  storePath: string;
}>;

export type ContinuationSessionHold = Readonly<{
  entry: SessionEntry | undefined;
  /** Synchronous: false once this session's id or lifecycle revision moved from `entry`'s. */
  isCurrent: () => boolean;
  release: () => void;
}>;

const MAX_HOLD_READS = 8;

/**
 * One session row, read by the agent worker: PostgreSQL has no main-thread reads. The caller owns
 * the copy; a prepared worker row is frozen, and chain-state callers update theirs in place.
 */
export async function readContinuationSession(
  scope: Omit<ContinuationSessionScope, "agentId"> & { agentId?: string },
): Promise<SessionEntry | undefined> {
  return structuredClone(await readSessionEntryReadOnlyInWorker(scope));
}

/**
 * Reads the row and follows its committed session id and lifecycle revision, so a caller can check
 * them synchronously right before a claim, spawn or provider call. The row is read again once it is
 * followed: a rotation that commits during the first read is seen by one or the other.
 */
export async function holdContinuationSession(
  scope: ContinuationSessionScope,
): Promise<ContinuationSessionHold> {
  const memory = captureMemoryExactSessionReader(scope);
  if (memory) {
    const sessionKey = resolveSqliteSessionKey(scope.sessionKey, memory.agentId);
    const entry = memory.read(sessionKey);
    return {
      entry,
      isCurrent: () =>
        entry !== undefined && isSameSessionLifecycle(memory.read(sessionKey), entry),
      release: () => {},
    };
  }
  for (let reads = 0; reads < MAX_HOLD_READS; reads += 1) {
    const followed = await followSessionGeneration(scope);
    if (!followed) {
      return { entry: undefined, isCurrent: () => false, release: () => {} };
    }
    try {
      const entry = await readContinuationSession(scope);
      if (entry && isSameSessionLifecycle(followed.readCurrent(), entry)) {
        return {
          entry,
          isCurrent: () => isSameSessionLifecycle(followed.readCurrent(), entry),
          release: followed.release,
        };
      }
      await followed.prepareRead();
    } catch (error) {
      followed.release();
      throw error;
    }
    followed.release();
  }
  throw new Error("The continuation's session kept changing while it was read; retry.");
}

async function followSessionGeneration(scope: ContinuationSessionScope) {
  return await withSessionEntryReadOnlyInWorker(
    scope,
    () => {},
    async (read, owner) => {
      if (!read.ok) {
        throw read.error;
      }
      const { source } = owner;
      if (!read.value || !source) {
        return undefined;
      }
      return retainPreparedSessionGenerationFacts({
        databaseIdentity: `file:${source.databaseIdentity}`,
        sessionKey: resolveSqliteSessionKey(scope.sessionKey, source.agentId),
        entry: projectSessionSharingEntry(read.value),
      });
    },
  );
}

function isSameSessionLifecycle(
  current: Pick<SessionEntry, "sessionId" | "lifecycleRevision"> | null | undefined,
  expected: Pick<SessionEntry, "sessionId" | "lifecycleRevision">,
): boolean {
  return (
    current?.sessionId === expected.sessionId &&
    current.lifecycleRevision === expected.lifecycleRevision
  );
}
