import type { SessionEntry } from "../../config/sessions/types.js";
import type * as ContinuationSession from "./continuation-session.js";

/**
 * Continuation session reads for a suite that scripts `loadSessionEntry`: the scripted loader
 * answers them, and a held session is current while the loader still names the same occurrence.
 */
export async function continuationSessionsFromScriptedAccessor(): Promise<
  typeof ContinuationSession
> {
  const { loadSessionEntry } = await import("../../config/sessions/session-accessor.js");
  const load = (
    scope: Parameters<typeof ContinuationSession.readContinuationSession>[0],
  ): SessionEntry | undefined =>
    loadSessionEntry({ hydrateSkillPromptRefs: false, readConsistency: "latest", ...scope });
  return {
    readContinuationSession: async (scope) => load(scope),
    holdContinuationSession: async (scope) => {
      const entry = load(scope);
      return {
        entry,
        isCurrent: () => {
          const current = load(scope);
          return (
            entry !== undefined &&
            current?.sessionId === entry.sessionId &&
            current.lifecycleRevision === entry.lifecycleRevision
          );
        },
        release: () => {},
      };
    },
  };
}
