import type { Command } from "commander";
import { terminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { defaultRuntime } from "../../runtime.js";
import { gatewayAction } from "./gateway-action.js";

export function addGatewayStartHoldCommand(gateway: Command): void {
  gateway
    .command("start-hold")
    .description("Show whether a Gateway start with these environment values stays on hold")
    .option("--expect-id <id>", "Fail unless this ID holds the start")
    .option("--json", "Output JSON", false)
    .action(
      gatewayAction(async (opts: { expectId?: string; json?: boolean }) => {
        const { inspectNextGatewayStart } = await import("../../infra/gateway-start-hold.js");
        const next = inspectNextGatewayStart();
        const closedId = next.state === "closed" ? next.id : undefined;
        const ok =
          closedId !== undefined && (opts.expectId === undefined || opts.expectId === closedId);
        const wrongId = closedId !== undefined && !ok;
        const summary = !next.held
          ? "A start with exactly these environment values is not on hold: it lets work through."
          : closedId === undefined
            ? "A start with exactly these environment values stays on hold, but no ID can open it until the record is repaired."
            : wrongId
              ? "A start with exactly these environment values stays on hold, but for a different ID than expected."
              : "A start with exactly these environment values stays on hold until it is opened with this ID.";
        if (opts.json) {
          defaultRuntime.writeJson({
            ok,
            ...next,
            ...(opts.expectId === undefined ? {} : { expectedId: opts.expectId }),
            summary,
          });
        } else {
          defaultRuntime.writeStdout(
            terminalText`Record: ${next.path} (${next.pathFromEnv ? "named by OPENCLAW_START_HOLD_FILE" : "default place"})`,
          );
          defaultRuntime.writeStdout(
            `State: ${next.state}${next.state === "unusable" ? ` (${next.reason})` : ""}`,
          );
          if ("id" in next) {
            defaultRuntime.writeStdout(`ID: ${next.id}`);
          }
          if (opts.expectId !== undefined) {
            defaultRuntime.writeStdout(terminalText`Expected ID: ${opts.expectId}`);
          }
          defaultRuntime.writeStdout(summary);
        }
        if (!ok) {
          defaultRuntime.exit(1);
        }
      }, "Gateway start hold check failed"),
    );
}
