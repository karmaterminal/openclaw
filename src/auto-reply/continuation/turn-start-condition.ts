/**
 * Running turns whose later work starts only while one person still has access (`startOnly` in
 * `WorkElector`). The tools ask by run, because nothing else about such a turn names the person.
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
  return elector?.kind === "person" && elector.startOnly
    ? { ...(elector.source ? { source: elector.source } : {}) }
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
