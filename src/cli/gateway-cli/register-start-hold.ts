import type { Command } from "commander";
import { terminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { defaultRuntime } from "../../runtime.js";
import { gatewayAction } from "./gateway-action.js";

export function addGatewayStartHoldCommand(gateway: Command): void {
  gateway
    .command("start-hold")
    .description("Read the Gateway start record and check that it is closed")
    .option("--expect-id <id>", "Fail unless the record has this ID")
    .option("--json", "Output JSON", false)
    .action(
      gatewayAction(async (opts: { expectId?: string; json?: boolean }) => {
        const { inspectGatewayStartRecord } = await import("../../infra/gateway-start-hold.js");
        const record = inspectGatewayStartRecord();
        const matches =
          record.state === "closed" && (opts.expectId === undefined || opts.expectId === record.id);
        const at = `The record at ${record.path}`;
        let summary: string;
        if (record.state === "absent") {
          summary = `There is no record at ${record.path}.`;
        } else if (record.state === "unusable") {
          summary = `${at} cannot be used: ${record.reason}.`;
        } else if (record.state === "open") {
          summary = `${at} is open.`;
        } else if (opts.expectId === undefined) {
          summary = `${at} is closed with id ${record.id}.`;
        } else {
          summary = matches
            ? `${at} is closed and matches ${record.id}.`
            : `${at} is closed with id ${record.id}, not ${JSON.stringify(opts.expectId)}.`;
        }
        if (opts.json) {
          defaultRuntime.writeJson({
            ok: matches,
            ...record,
            ...(opts.expectId === undefined ? {} : { expectedId: opts.expectId }),
            summary,
          });
        } else {
          defaultRuntime.writeStdout(terminalText`${summary}`);
          defaultRuntime.writeStdout(
            record.pathFromEnv
              ? "OPENCLAW_START_HOLD_FILE names this path."
              : "This is the default path: OPENCLAW_START_HOLD_FILE is not set.",
          );
        }
        if (!matches) {
          defaultRuntime.exit(1);
        }
      }, "Gateway start record check failed"),
    );
}
