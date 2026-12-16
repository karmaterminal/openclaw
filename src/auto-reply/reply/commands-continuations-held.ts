import { assertAdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { captureSessionRecipientAuthority } from "../../config/sessions/session-sharing-store.async.js";
import { getGatewayLocalUserIngress } from "../../gateway/local-user-ingress.js";
import { scheduleSessionDelivery } from "../../infra/session-delivery-queue-runtime.js";
import { createSqliteWorkerWriteAdmission } from "../../infra/sqlite-worker-store.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "../../state/openclaw-state-worker-store.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import type { HandleCommandsParams } from "./commands-types.js";

const denied = "An admitted administrator is required for held notices.";

export async function handleHeldNoticeCommand(
  params: HandleCommandsParams,
  sourceSessionKey: string,
  action: string,
  args: readonly string[],
): Promise<string> {
  const ctx = params.rootCtx ?? params.ctx;
  const channel = getCommandOwnerAuthority(ctx);
  const supplied = params.opts?.operatorAuthority;
  const authority = channel?.operatorAuthority
    ? !supplied || supplied === channel.operatorAuthority
      ? channel.operatorAuthority
      : undefined
    : getGatewayLocalUserIngress(ctx)
      ? supplied
      : undefined;
  if (!authority || !authority.grant.owner || !authority.profileId) {
    return denied;
  }
  assertAdmittedRunOperatorAuthority(authority);
  const destination = action === "release" ? args[1] : undefined;
  const destAgent = destination ? parseAgentSessionKey(destination)?.agentId : undefined;
  const sourceAgent = parseAgentSessionKey(sourceSessionKey)?.agentId;
  if (sourceAgent && sourceAgent !== params.agentId) {
    return denied;
  }
  const agents = authority.rolePolicy?.agents;
  if (
    agents &&
    agents !== "*" &&
    (!agents.includes(params.agentId) || (destAgent && !agents.includes(destAgent)))
  ) {
    return denied;
  }
  const context = captureOpenClawStateWorkerContext();
  const assertCurrent = () => {
    context.admission.assertCurrent();
    authority.signal?.throwIfAborted();
    params.commandInvocationSignal?.throwIfAborted();
    params.opts?.abortSignal?.throwIfAborted();
    params.command.assertAuthorizedCurrent?.();
    if (channel && !channel.isCurrent()) {
      throw new Error(denied);
    }
  };
  assertCurrent();
  if (action === "held" && !args.length) {
    const ids = await runOpenClawStateWorkerOperation(
      context,
      (scope) =>
        scope.execute({
          type: "sessionDelivery.listHeld",
          input: { sourceSessionKey },
        }),
      { assertCurrent },
    );
    assertCurrent();
    return ids.length
      ? `Open held notices (${ids.length}):\n${ids.map((item) => item.id).join("\n")}`
      : "No open held notices for this session.";
  }
  const id = args[0];
  if (!id || (action === "release" ? args.length !== 2 || !destAgent : args.length !== 1)) {
    return "Use /continuations held, inspect <id>, release <id> <agent:… destination>, or drop <id>.";
  }
  if (action === "inspect" || action === "release") {
    const item = await runOpenClawStateWorkerOperation(
      context,
      (scope) =>
        scope.execute({
          type: "sessionDelivery.inspectHeld",
          input: { id, sourceSessionKey },
        }),
      { assertCurrent },
    );
    assertCurrent();
    if (item.status === "not_found") {
      return "Held notice not found in this session.";
    }
    if (item.status === "disposed") {
      if (action === "release") {
        return `Notice ${id} already has an administrator decision: ${item.decision.action}. Nothing changed.`;
      }
      return `Notice ${id}: administrator ${item.decision.actor} recorded ${item.decision.action}${item.decision.destination?.noticeTarget ? ` to ${item.decision.destination.noticeTarget.sessionKey}` : ""}.`;
    }
    if (action === "inspect") {
      return `Notice ${id} is open and held. Inspection does not release it.`;
    }
  }
  if (action !== "drop" && action !== "release") {
    return "Unknown held notice action.";
  }
  const target =
    destination && destAgent
      ? await captureSessionRecipientAuthority(
          {
            agentId: destAgent,
            sessionKey: destination,
          },
          { includeNoticeTarget: true },
        )
      : undefined;
  if (
    action === "release" &&
    (!target?.noticeTarget ||
      target.noticeTarget.sessionKey !== destination ||
      target.noticeTarget.agentId !== destAgent)
  ) {
    return "The destination cannot be verified. The notice remains held.";
  }
  const item = { id, sourceSessionKey, actor: authority.profileId };
  const command =
    action === "release" && target
      ? { ...item, action: "release" as const, destination: target }
      : { ...item, action: "drop" as const };
  const result = await runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        type: "sessionDelivery.decideHeld",
        input: command,
      }),
    {
      assertCurrent,
      createAdmission: createSqliteWorkerWriteAdmission(assertCurrent, [
        context.admission.databasePath,
      ]),
    },
  );
  if (result.status === "not_held") {
    return "Held notice not found in this session.";
  }
  if (result.status === "already_decided") {
    return `Notice ${id} already has an administrator decision: ${result.decision.action}. Nothing changed.`;
  }
  if (result.decision.releaseId) {
    await scheduleSessionDelivery(result.decision.releaseId, context);
  }
  return `Administrator decision recorded for ${id}: ${result.decision.action}${destination ? ` to ${destination}` : ""}.`;
}
