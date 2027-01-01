import { terminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import { parseLogsPositiveInt } from "../../cli/logs-cli.options.js";
import { formatDurationHuman } from "../../infra/format-time/format-duration.js";
import { listHeldDeliveries } from "../../infra/outbound/held-deliveries.js";
import { defaultRuntime } from "../../runtime.js";

export async function channelsHeldDeliveriesListCommand(options: {
  limit?: string | number;
  json?: boolean;
}): Promise<void> {
  const { store, total, deliveries } = await listHeldDeliveries(
    parseLogsPositiveInt(options.limit, 100, "--limit"),
  );
  if (options.json) {
    defaultRuntime.writeJson({ store, total, heldDeliveries: deliveries });
    return;
  }
  defaultRuntime.log(theme.heading(`Held deliveries (${total})`));
  defaultRuntime.log(
    store.engine === "sqlite"
      ? terminalText`Store: ${store.path}`
      : terminalText`Store: PostgreSQL schema ${store.schema}, named by ${store.path}`,
  );
  if (total === 0) {
    defaultRuntime.log(theme.muted("No held deliveries."));
    return;
  }
  const now = Date.now();
  const ago = (at: number) => `${formatDurationHuman(Math.max(0, now - at))} ago`;
  for (const entry of deliveries) {
    const channel = [entry.channel ?? "unknown", entry.accountId].filter(Boolean).join("/");
    defaultRuntime.log(
      terminalText`- ${entry.id}: ${entry.reason ?? "no reason recorded"}; queue=${entry.queue}; channel=${channel}; agent=${entry.agentId ?? "unknown"}; session=${entry.sessionKey ?? "none"}; attempts=${entry.attempts}; payloads=${entry.payloadCount ?? "unknown"}; attachments=${entry.attachmentCount ?? "unknown"}; queued ${ago(entry.queuedAt)}; held ${entry.heldAt === undefined ? "at an unknown time" : ago(entry.heldAt)}`,
    );
  }
  if (deliveries.length < total) {
    defaultRuntime.log(
      theme.muted(`Showing ${deliveries.length} of ${total}. Use --limit to show more.`),
    );
  }
}
