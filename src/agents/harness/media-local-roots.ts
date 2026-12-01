import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getAgentScopedMediaLocalRoots } from "../../media/local-roots.js";
import { readAdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import { resolveSessionPermissionCoreToolPolicy } from "../session-permission-exec-mode.js";
import { resolveEffectiveToolFsWorkspaceOnly } from "../tool-fs-policy.js";

/**
 * Full filesystem access as the attempt's workspace policy prepares it: no sandbox, no required
 * workspace, no session permission mode that confines the workspace, no configured
 * `tools.fs.workspaceOnly` and no participation ceiling. Anything else is confined.
 */
export function hasHarnessFullFilesystemAccess(
  attempt: Partial<EmbeddedRunAttemptParams>,
  config?: OpenClawConfig,
): boolean {
  return (
    !attempt.sandbox?.enabled &&
    !attempt.requireWorkspaceOnly &&
    !(
      attempt.permissionMode &&
      resolveSessionPermissionCoreToolPolicy({ mode: attempt.permissionMode }).workspaceOnly
    ) &&
    !resolveEffectiveToolFsWorkspaceOnly({ cfg: config, agentId: attempt.agentId }) &&
    !readAdmittedRunOperatorAuthority(attempt.admittedRunContext)?.participationCeiling
  );
}

/**
 * Host roots for media read by a session running in `workspaceDir`. Full access reads what the
 * agent's canonical session reads plus its own workspace, so a session in a worktree still loads
 * media staged in the agent workspace. Any other access keeps the session-scoped roots: its own
 * workspace, without the shared one.
 */
export function resolveHarnessSessionMediaLocalRoots(params: {
  config?: OpenClawConfig;
  agentId: string;
  workspaceDir: string;
  fullAccess: boolean;
}): readonly string[] {
  const config = params.config ?? {};
  const sessionRoots = getAgentScopedMediaLocalRoots(config, params.agentId, params.workspaceDir);
  if (!params.fullAccess) {
    return sessionRoots;
  }
  // The session-scoped list admits the session workspace exactly as that form validates it.
  return [...new Set([...getAgentScopedMediaLocalRoots(config, params.agentId), ...sessionRoots])];
}
