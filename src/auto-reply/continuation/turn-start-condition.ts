/**
 * Running turns of a person who has no authority on them: their channel only asserts who writes, or
 * the turn dropped its senders (`startOnly` in `WorkElector`). Later work starts only while that
 * person has access. The tools ask by run, because nothing else about such a turn names them.
 */
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { TurnStartCondition, WorkElector } from "./types.js";

const running = resolveGlobalSingleton(
  Symbol.for("openclaw.turnStartConditions"),
  () => new Map<string, TurnStartCondition>(),
);

export function toTurnStartCondition(
  elector: WorkElector | undefined,
): TurnStartCondition | undefined {
  return elector?.kind === "person" && (elector.startOnly || !elector.authority)
    ? {
        ...(elector.source ? { source: elector.source } : {}),
        ...(elector.startOnly ? { startOnly: true } : {}),
      }
    : undefined;
}

/** Lists the turn while it runs; call the result when it ends. */
export function trackTurnStartCondition(
  runId: string,
  elector: WorkElector | undefined,
): () => void {
  const condition = toTurnStartCondition(elector);
  if (!condition) {
    return () => {};
  }
  running.set(runId, condition);
  return () => {
    if (running.get(runId) === condition) {
      running.delete(runId);
    }
  };
}

export function readTurnStartCondition(runId: string | undefined): TurnStartCondition | undefined {
  return runId === undefined ? undefined : running.get(runId);
}
