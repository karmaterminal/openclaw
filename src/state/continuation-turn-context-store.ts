import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";
import type { ContinuationLedgerOwner } from "./continuation-ledger-store.js";

export type ContinuationTurnExecutionContext = {
  /** The agent's SQLite store. Absent when the ledger is reached through the agent's worker. */
  db?: DatabaseSync;
  /** Set instead of `db`: whose worker owns the ledger, and what this Gateway knows of the turn. */
  worker?: { owner: ContinuationLedgerOwner; fenced: boolean };
  turnRunId: string;
  entryIds: readonly string[];
  rootEntryIds: readonly string[];
  frozenContextEntryIds?: readonly string[];
  pendingActionId?: string | null;
  existingInvocationKey?: string | null;
  invocationHandle?: { invocationKey?: string };
};

const continuationTurnContextStorage = new AsyncLocalStorage<ContinuationTurnExecutionContext>();

/** @internal Directly tested; production calls via runWithAdoptedContinuationTurnContext. */
export function runWithContinuationTurnContext<T>(
  ctx: ContinuationTurnExecutionContext,
  fn: () => T,
): T {
  return continuationTurnContextStorage.run(ctx, fn);
}

export function getActiveContinuationTurnContext(): ContinuationTurnExecutionContext | undefined {
  return continuationTurnContextStorage.getStore();
}
