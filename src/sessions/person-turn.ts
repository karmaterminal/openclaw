/**
 * Which running turns a person's own message started, for decisions that must not rest on the
 * transcript or on whom a session once belonged to. A turn that is not listed proves nobody:
 * timers, wakes, relayed messages and unknown triggers all look like that.
 */
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/** Shared by every copy of the queued run, so what joins one of them is known to all. */
export type PersonTurn = {
  /** Something else joined the turn; what the model does next cannot be told apart. */
  joinedByOther?: true;
};

const running = resolveGlobalSingleton(
  Symbol.for("openclaw.personTurns"),
  () => new Map<string, PersonTurn>(),
);

/** Lists the turn while it runs; call the result when it ends. */
export function trackPersonTurn(runId: string, turn: PersonTurn | undefined): () => void {
  if (!turn) {
    return () => {};
  }
  running.set(runId, turn);
  return () => {
    if (running.get(runId) === turn) {
      running.delete(runId);
    }
  };
}

export function isPersonTurn(turn: PersonTurn | undefined): boolean {
  return turn !== undefined && turn.joinedByOther !== true;
}

export function isPersonTurnRunning(runId: string | undefined): boolean {
  return runId !== undefined && isPersonTurn(running.get(runId));
}

/** Input that is not the same person's reached this running turn. */
export function noteOtherTurnInput(runId: string | undefined): void {
  const turn = runId === undefined ? undefined : running.get(runId);
  if (turn) {
    turn.joinedByOther = true;
  }
}
