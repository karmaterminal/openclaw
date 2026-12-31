// The continuation ledger refuses to adopt a wake while a compaction may still replace the session.
// This is that window: opened before the compaction, closed with what it did.
import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { formatErrorMessage } from "../../infra/errors.js";
import { withSqliteDatabaseWriteScope } from "../../infra/sqlite-database-admission.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  beginSessionTransitionInWorker,
  continuationLedgerNeedsWorker,
  finishSessionTransitionInWorker,
} from "../../state/continuation-ledger-store.js";
import {
  abortSessionTransitionJournal,
  beginSessionTransitionJournal,
  commitSessionTransitionJournal,
  trackOpenSessionTransition,
} from "../../state/continuation-lineage-adoption.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";

const log = createSubsystemLogger("continuation/ledger");

const FINISH_RETRY_MIN_MS = 1_000;
const FINISH_RETRY_MAX_MS = 60_000;

type Transition = Parameters<typeof beginSessionTransitionJournal>[1];
type TransitionOutcome = Parameters<typeof finishSessionTransitionInWorker>[1];
type TransitionJournal = {
  begin: (transition: Transition) => Promise<void> | void;
  finish: (outcome: TransitionOutcome) => Promise<unknown> | void;
};

export type CompactionTransition = {
  /** The first outcome stands; later calls change nothing. */
  finish: (
    committed: boolean,
    next?: { sessionId?: string; lifecycleRevision?: string },
  ) => Promise<void>;
};

/** Undefined when the agent has no database, so no ledger to hold. */
function openTransitionJournal(agentId: string, sessionKey: string): TransitionJournal | undefined {
  const env = process.env;
  if (continuationLedgerNeedsWorker()) {
    const owner = { agentId, env };
    return {
      begin: (transition) => beginSessionTransitionInWorker(owner, transition),
      finish: (outcome) => finishSessionTransitionInWorker(owner, outcome),
    };
  }
  if (!fs.existsSync(resolveOpenClawAgentSqlitePath({ agentId, env }))) {
    return undefined;
  }
  // Opened for each write: a retry may come after this handle was replaced.
  const write = (operation: (db: DatabaseSync) => void) => {
    // SAFETY: SQLite continuation custody operates only on SQLite database connections.
    const db = openOpenClawAgentDatabase({ agentId, env }).db as DatabaseSync;
    withSqliteDatabaseWriteScope(db, [sessionKey], () => operation(db));
  };
  return {
    begin: (transition) => write((db) => beginSessionTransitionJournal(db, transition)),
    finish: (outcome) =>
      write((db) => {
        if (outcome.committed) {
          commitSessionTransitionJournal(db, outcome.journal);
        } else {
          abortSessionTransitionJournal(db, outcome.intentId);
        }
      }),
  };
}

export async function beginCompactionTransition(params: {
  operationId: string;
  agentId: string;
  sessionKey: string;
  sessionId: string;
  lifecycleRevision: string;
}): Promise<CompactionTransition> {
  const { operationId, agentId, sessionKey, sessionId, lifecycleRevision } = params;
  const journal = openTransitionJournal(agentId, sessionKey);
  if (!journal) {
    return { finish: async () => {} };
  }
  const releaseOpenTransition = trackOpenSessionTransition(operationId);
  try {
    await journal.begin({
      intentId: operationId,
      agentId,
      sessionKey,
      kind: "compaction",
      predecessorSessionId: sessionId,
      predecessorLifecycleRevision: lifecycleRevision,
      predecessorRecipientEpoch: null,
      now: Date.now(),
    });
  } catch (error) {
    // It may have been written without an answer, so it is finished all the same.
    log.warn(
      `[continuation:transition-begin-failed] session=${sessionKey} error=${formatErrorMessage(error)}`,
    );
  }
  /**
   * The compaction is over, so a database that does not answer must not change its result. Until
   * this is written the session adopts no wake, so it keeps trying; a restart ends it at boot.
   */
  const write = async (outcome: TransitionOutcome, retryMs: number): Promise<void> => {
    try {
      await journal.finish(outcome);
      releaseOpenTransition();
    } catch (error) {
      log.warn(
        `[continuation:transition-finish-failed] session=${sessionKey} retryMs=${retryMs} error=${formatErrorMessage(error)}`,
      );
      const retry = setTimeout(
        () => void write(outcome, Math.min(retryMs * 2, FINISH_RETRY_MAX_MS)),
        retryMs,
      );
      retry.unref?.();
    }
  };
  let finished = false;
  return {
    finish: async (committed, next) => {
      if (finished) {
        return;
      }
      finished = true;
      await write(
        committed
          ? {
              committed: true,
              journal: {
                intentId: operationId,
                committedSessionId: next?.sessionId ?? sessionId,
                committedLifecycleRevision: next?.lifecycleRevision ?? lifecycleRevision,
                committedRecipientEpoch: null,
              },
            }
          : { committed: false, intentId: operationId },
        FINISH_RETRY_MIN_MS,
      );
    },
  };
}
