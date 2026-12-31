import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { withoutGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { runOutsideOperatorToolGatewayAuthority } from "../../gateway/operator-tool-gateway-authority.js";
import type { GatewayContextResolver } from "../../gateway/server-methods/types.js";
import { createSyntheticPluginRuntimeClient } from "../../gateway/server-plugin-runtime-client.js";
import {
  type getInProcessGatewayRequestContext,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";

/**
 * Runs saved operator work under the authority this Gateway just admitted for it. That authority
 * replaces the caller's scope whole: whoever armed the timer authorizes nothing.
 */
export function runInRestoredOperatorScope<T>(
  params: {
    authority: AdmittedRunOperatorAuthority;
    context: NonNullable<ReturnType<typeof getInProcessGatewayRequestContext>>;
    resolveGatewayContext: GatewayContextResolver;
  },
  run: () => Promise<T>,
): Promise<T> {
  const { authority, context, resolveGatewayContext } = params;
  const client = createSyntheticPluginRuntimeClient({
    operatorRoleActor: { kind: "operator", profileId: authority.profileId },
    operatorRunAuthority: authority,
    scopes: [...authority.scopes],
  });
  return withoutGatewayToolCallerIdentity(() =>
    runOutsideOperatorToolGatewayAuthority(() =>
      withPluginRuntimeGatewayRequestScope(
        { context, resolveGatewayContext, client, isWebchatConnect: () => false },
        run,
      ),
    ),
  );
}
