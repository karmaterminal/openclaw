import type { EmbeddedRunAttemptParamsV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import { getAgentScopedMediaLocalRoots } from "openclaw/plugin-sdk/media-local-roots";

/**
 * Host roots for media a steer names. The host widens a session's roots only under its captured
 * Full filesystem access; ask it only while Codex leaves the attempt unconfined too: no sandbox
 * Codex placed, and a permission mode its app-server policy kept unset or Full. Otherwise, or
 * without the host capability, the session-scoped roots apply.
 */
export function resolveCodexSteeringMediaLocalRoots(
  attempt: Pick<
    EmbeddedRunAttemptParamsV2,
    "config" | "hostCapabilities" | "permissionMode" | "workspaceDir"
  >,
  agentId: string,
  sandbox: { enabled?: boolean } | null | undefined,
): readonly string[] {
  const unconfined =
    !sandbox?.enabled && (!attempt.permissionMode || attempt.permissionMode === "full");
  return (
    (unconfined
      ? attempt.hostCapabilities.resolveMediaLocalRoots?.({
          agentId,
          workspaceDir: attempt.workspaceDir,
        })
      : undefined) ??
    getAgentScopedMediaLocalRoots(attempt.config ?? {}, agentId, attempt.workspaceDir)
  );
}
