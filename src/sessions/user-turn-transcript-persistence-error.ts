import type { CreateUserTurnTranscriptRecorderParams } from "./user-turn-transcript.types.js";

/**
 * The recorder's persistence error sink, moved out of user-turn-transcript.ts unchanged (that file
 * sits at its line cap). A caller-supplied handler wins; otherwise the failure is logged verbosely.
 */
export function createUserTurnPersistenceErrorHandler(
  params: Pick<CreateUserTurnTranscriptRecorderParams, "errorContext" | "onPersistenceError">,
): (error: unknown) => void {
  return (error: unknown) => {
    if (params.onPersistenceError) {
      try {
        params.onPersistenceError(error);
      } catch {
        // Diagnostics cannot change an already committed transcript outcome.
      }
      return;
    }
    void import("../globals.js")
      .then(({ logVerbose }) => {
        logVerbose(
          `failed to persist ${params.errorContext ?? "user turn transcript"}: ${String(error)}`,
        );
      })
      .catch(() => undefined);
  };
}
