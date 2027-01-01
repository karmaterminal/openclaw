import os from "node:os";
import { formatByteSize } from "@openclaw/normalization-core";
import { terminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import { throwExpectedCliError } from "../../cli/expected-cli-error.js";
import { runWithLocalStateOwner } from "../../cli/local-state-owner.js";
import { parseLogsPositiveInt } from "../../cli/logs-cli.options.js";
import { promptYesNo } from "../../cli/prompt.js";
import { captureDeliveryQueueStateContext } from "../../infra/delivery-queue-state-context.js";
import { formatDurationHuman } from "../../infra/format-time/format-duration.js";
import {
  readDeliveryQueueRowStatus,
  readHeldDeliveryDetails,
  readHeldDeliveryInventory,
} from "../../infra/outbound/held-deliveries.js";
import type {
  HeldDeliveryDetail,
  HeldDeliveryStore,
} from "../../infra/outbound/held-deliveries.types.js";
import {
  closeHeldDelivery,
  deleteHeldDelivery,
  recordHeldDeliveryResend,
  type HeldDeliveryCloseResult,
  type HeldDeliveryDeleteResult,
  type HeldDeliveryResendOutcome,
} from "../../infra/outbound/held-delivery-actions.js";
import type { HeldDeliveryClosure } from "../../infra/outbound/held-delivery-record.js";
import { defaultRuntime } from "../../runtime.js";

type HeldListOptions = {
  channel?: string;
  account?: string;
  limit?: string | number;
  json?: boolean;
};
type HeldTargetOptions = { queue?: string; revision?: string; json?: boolean };
type HeldConfirmOptions = HeldTargetOptions & { yes?: boolean };

export const HELD_RESEND_WARNING =
  "The first attempt may have arrived. Resending can deliver this message twice.";

const ago = (at: number, now = Date.now()) => `${formatDurationHuman(Math.max(0, now - at))} ago`;
const when = (at: number | undefined) =>
  at === undefined ? "unknown" : `${new Date(at).toISOString()} (${ago(at)})`;
const bytes = (count: number) =>
  formatByteSize(count, {
    style: "legacy-binary",
    maxUnit: "giga",
    separator: " ",
    fractionDigits: (_value, unit) => (unit === "byte" ? null : 1),
  });

function storeLine(store: HeldDeliveryStore): string {
  return store.engine === "sqlite"
    ? terminalText`Store: ${store.path}`
    : terminalText`Store: PostgreSQL schema ${store.schema}, named by ${store.path}`;
}

function trimmed(value: string | undefined, flag: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const text = value.trim();
  if (!text) {
    throwExpectedCliError(`${flag} can't be blank.`);
  }
  return text;
}

export async function channelsHeldListCommand(options: HeldListOptions): Promise<void> {
  const channel = trimmed(options.channel, "--channel");
  const accountId = trimmed(options.account, "--account");
  const inventory = await readHeldDeliveryInventory({
    limit: parseLogsPositiveInt(options.limit, 100, "--limit"),
    ...(channel ? { channel } : {}),
    ...(accountId ? { accountId } : {}),
  });
  const { store, total, deliveries, keptAttachments } = inventory;
  if (options.json) {
    defaultRuntime.writeJson({
      store,
      total,
      oldestHeldAt: inventory.oldestHeldAt,
      oldestQueuedAt: inventory.oldestQueuedAt,
      keptAttachments,
      heldDeliveries: deliveries,
    });
    return;
  }
  defaultRuntime.log(theme.heading(`Held messages (${total})`));
  defaultRuntime.log(storeLine(store));
  if (total === 0) {
    defaultRuntime.log(theme.muted("No held messages."));
    return;
  }
  const now = Date.now();
  for (const entry of deliveries) {
    const held =
      entry.heldAt === undefined ? "held at an unknown time" : `held ${ago(entry.heldAt, now)}`;
    defaultRuntime.log(
      terminalText`- ${entry.id}: ${entry.reason}; channel=${entry.channel ?? "unknown"}; account=${entry.accountId ?? "unknown"}; ${held}; attachments=${entry.attachmentCount ?? "unknown"}`,
    );
  }
  const oldest =
    inventory.oldestHeldAt !== undefined
      ? `Oldest held ${ago(inventory.oldestHeldAt, now)}.`
      : inventory.oldestQueuedAt !== undefined
        ? `Oldest queued ${ago(inventory.oldestQueuedAt, now)}.`
        : "";
  defaultRuntime.log(
    `${total} held. ${oldest} Kept attachments: ${keptAttachments.files} ${keptAttachments.files === 1 ? "file" : "files"}, ${bytes(keptAttachments.bytes)}.`,
  );
  if (deliveries.length < total) {
    defaultRuntime.log(
      theme.muted(`Showing ${deliveries.length} of ${total}. Use --limit to show more.`),
    );
  }
}

async function readOneHeld(
  id: string,
  options: HeldTargetOptions,
): Promise<{ store: HeldDeliveryStore; detail: HeldDeliveryDetail }> {
  const queue = trimmed(options.queue, "--queue");
  const { store, matches } = await readHeldDeliveryDetails({ id, ...(queue ? { queue } : {}) });
  const [detail] = matches;
  if (!detail) {
    throwExpectedCliError(
      terminalText`No held message ${id}${queue ? ` in queue ${queue}` : ""}. List them with openclaw channels held list.`,
    );
  }
  if (matches.length > 1) {
    throwExpectedCliError(
      terminalText`Held message id ${id} is in several queues (${matches.map((match) => match.queue).join(", ")}). Pass --queue with one of them.`,
    );
  }
  return { store, detail };
}

function describeClosure(closure: HeldDeliveryClosure): string {
  const by = `on ${when(closure.at)} by ${closure.by}`;
  switch (closure.kind) {
    case "closed":
      return `closed without sending ${by}, with the note "${closure.note}"`;
    case "resent":
      return `resent ${by} as new message ${closure.resendId}`;
    case "deleted":
      return `deleted ${by}${closure.previous ? ` after it was ${describeClosure(closure.previous)}` : ""}`;
  }
  const exhaustive: never = closure;
  return exhaustive;
}

function describeDeliveryStatus(status: string | undefined): string {
  switch (status) {
    case "completed":
      return "sent";
    case "held":
      return "held, because the channel didn't confirm it either";
    case "failed":
      return "failed, and OpenClaw won't retry it";
    case "pending":
      return "queued, not sent yet";
    default:
      return "unknown";
  }
}

export async function channelsHeldShowCommand(
  id: string,
  options: HeldTargetOptions,
): Promise<void> {
  const { store, detail } = await readOneHeld(id, options);
  if (options.json) {
    defaultRuntime.writeJson({ store, heldDelivery: detail });
    return;
  }
  const line = (label: string, value: string | number | undefined) =>
    defaultRuntime.log(terminalText`${label}: ${value ?? "unknown"}`);
  defaultRuntime.log(theme.heading(terminalText`Held message ${detail.id}`));
  defaultRuntime.log(storeLine(store));
  line(
    "Status",
    detail.closure ? describeClosure(detail.closure) : "held, not sent again automatically",
  );
  if (detail.resend) {
    line("New message", `${detail.resend.id} (${describeDeliveryStatus(detail.resend.status)})`);
  }
  line("Queue", detail.queue);
  line("Revision", detail.revision);
  line("Channel", detail.channel);
  line("Account", detail.accountId);
  line("Target", detail.target);
  if (detail.threadId !== undefined) {
    line("Thread", detail.threadId);
  }
  line("Agent", detail.agentId);
  line("Session", detail.sessionKey);
  line("Reason", detail.reason);
  line("Channel error", detail.lastError);
  defaultRuntime.log("Timeline:");
  defaultRuntime.log(`  queued: ${when(detail.queuedAt)}`);
  defaultRuntime.log(`  attempts: ${detail.attempts}`);
  defaultRuntime.log(`  last attempt: ${when(detail.lastAttemptAt)}`);
  defaultRuntime.log(`  send started: ${when(detail.sendStartedAt)}`);
  defaultRuntime.log(`  became uncertain: ${when(detail.heldAt)}`);
  if (detail.closure) {
    defaultRuntime.log(
      terminalText`  ${detail.closure.kind}: ${when(detail.closure.at)} by ${detail.closure.by}`,
    );
  }
  const receipts = (detail.parts ?? []).flatMap((part) =>
    part.messageIds ? [`part ${part.index + 1}: ${part.messageIds.join(", ")}`] : [],
  );
  if (detail.legacyReceipt) {
    receipts.push(`message ${detail.legacyReceipt.messageId ?? "id unknown"} (older send record)`);
  }
  line(
    "Receipts from the channel",
    receipts.length > 0 ? receipts.join(", ") : "none. Whether any part arrived is unknown",
  );
  if (!detail.parts) {
    defaultRuntime.log(
      theme.muted(detail.closure?.kind === "deleted" ? "Content: deleted." : "Content: unknown."),
    );
  } else {
    defaultRuntime.log(`Parts (${detail.parts.length}):`);
    for (const part of detail.parts) {
      defaultRuntime.log(terminalText`  [${part.index + 1}] text: ${part.text ?? "(none)"}`);
      for (const media of part.media) {
        defaultRuntime.log(terminalText`      attachment: ${media}`);
      }
      if (part.otherFields.length > 0) {
        defaultRuntime.log(terminalText`      also carries: ${part.otherFields.join(", ")}`);
      }
    }
  }
  if (detail.owing) {
    defaultRuntime.log(
      theme.muted(
        "Its hold is still being recorded. Start the Gateway so it can finish before you close, resend, or delete it.",
      ),
    );
  } else if (detail.status === "held") {
    defaultRuntime.log(
      theme.muted(
        terminalText`Next: openclaw channels held close|resend|delete ${detail.id} --revision ${detail.revision}`,
      ),
    );
  }
}

function actorName(): string {
  try {
    return os.userInfo().username || "unknown";
  } catch {
    return "unknown";
  }
}

type Refusal = Extract<
  HeldDeliveryCloseResult | HeldDeliveryDeleteResult | HeldDeliveryResendOutcome["record"],
  {
    status:
      | "missing"
      | "ambiguous"
      | "changed"
      | "owing"
      | "not-held"
      | "unavailable"
      | "confirmed";
  }
>;

function refusalMessage(id: string, result: Refusal, nothing: string): string {
  switch (result.status) {
    case "missing":
      return terminalText`No held message ${id}. ${nothing}`;
    case "ambiguous":
      return terminalText`Held message id ${id} is in several queues (${result.queues.join(", ")}). ${nothing} Pass --queue with one of them.`;
    case "changed":
      return terminalText`Held message ${id} changed after it was read (revision ${result.revision} now). ${nothing} Review it with openclaw channels held show ${id}, then retry.`;
    case "owing":
      return terminalText`Held message ${id} is still being recorded. ${nothing} Start the Gateway so it can finish, then retry.`;
    case "not-held":
      return terminalText`Held message ${id} is no longer held${result.closure ? `. It was ${describeClosure(result.closure)}` : ""}. ${nothing}`;
    case "unavailable":
      return terminalText`Held message ${id} has no stored content to resend. ${nothing} Close or delete it instead.`;
    case "confirmed":
      return terminalText`The channel confirmed every part of held message ${id}. ${nothing} Close it instead.`;
  }
  const exhaustive: never = result;
  return exhaustive;
}

function refuse(id: string, result: Refusal, nothing: string): never {
  throwExpectedCliError(refusalMessage(id, result, nothing));
}

async function bindTarget(id: string, options: HeldTargetOptions) {
  const revision = trimmed(options.revision, "--revision");
  const { detail } = await readOneHeld(id, options);
  return {
    detail,
    target: { id, queue: detail.queue, revision: revision ?? detail.revision, actor: actorName() },
  };
}

async function confirm(question: string, options: HeldConfirmOptions, action: string) {
  if (options.yes) {
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY || options.json) {
    throwExpectedCliError(
      `${action} wasn't confirmed, so nothing changed. Run it in a terminal to answer the prompt, or add --yes.`,
    );
  }
  if (!(await promptYesNo(question))) {
    throwExpectedCliError(`${action} wasn't confirmed, so nothing changed.`);
  }
}

function withoutMedia<T extends { mediaSources?: string[] }>(result: T): Omit<T, "mediaSources"> {
  const { mediaSources: _mediaSources, ...rest } = result;
  return rest;
}

export async function channelsHeldCloseCommand(
  id: string,
  options: HeldTargetOptions & { note?: string },
): Promise<void> {
  const note = trimmed(options.note, "--note");
  if (!note) {
    throwExpectedCliError("--note is required. Say why the hold ends without sending.");
  }
  const { target } = await bindTarget(id, options);
  const result = await runWithLocalStateOwner<HeldDeliveryCloseResult>({
    method: "channels.held.close",
    params: { ...target, note },
    target: `held message ${id}`,
    recoveryCommand: `openclaw channels held show ${id}`,
    databaseEngine: "configured",
    runLocal: ({ assertCurrent, signal }) =>
      closeHeldDelivery(
        { id, queue: target.queue, revision: target.revision, by: target.actor, note },
        captureDeliveryQueueStateContext(),
        { assertCurrent, signal },
      ),
  });
  if (result.status !== "closed") {
    refuse(id, result, "Nothing changed.");
  }
  if (options.json) {
    defaultRuntime.writeJson(withoutMedia(result));
    return;
  }
  defaultRuntime.log(
    result.repeated
      ? terminalText`Held message ${id} was already ${describeClosure(result.closure)}`
      : terminalText`${theme.success("Closed")} held message ${id} without sending it. Closing doesn't mean it was delivered.`,
  );
}

export async function channelsHeldDeleteCommand(
  id: string,
  options: HeldConfirmOptions,
): Promise<void> {
  const { target } = await bindTarget(id, options);
  await confirm(
    terminalText`Delete held message ${id} and its content? It won't be sent, and this can't be undone.`,
    options,
    "Delete",
  );
  const result = await runWithLocalStateOwner<HeldDeliveryDeleteResult>({
    method: "channels.held.delete",
    params: target,
    target: `held message ${id}`,
    recoveryCommand: `openclaw channels held show ${id}`,
    databaseEngine: "configured",
    runLocal: ({ assertCurrent, signal }) =>
      deleteHeldDelivery(
        { id, queue: target.queue, revision: target.revision, by: target.actor },
        captureDeliveryQueueStateContext(),
        { assertCurrent, signal },
      ),
  });
  if (result.status !== "deleted") {
    refuse(id, result, "Nothing was deleted.");
  }
  if (options.json) {
    defaultRuntime.writeJson(withoutMedia(result));
    return;
  }
  defaultRuntime.log(
    result.repeated
      ? terminalText`Held message ${id} was already ${describeClosure(result.closure)}`
      : terminalText`${theme.success("Deleted")} held message ${id} and its content. It wasn't sent.`,
  );
}

export async function channelsHeldResendCommand(
  id: string,
  options: HeldConfirmOptions,
): Promise<void> {
  const { detail, target } = await bindTarget(id, options);
  if (!options.json) {
    defaultRuntime.log(theme.warn(HELD_RESEND_WARNING));
  }
  if (detail.status === "held") {
    await confirm(
      terminalText`Send held message ${id} again as a new message to ${detail.channel ?? "unknown channel"} ${detail.target ?? "unknown target"}?`,
      options,
      "Resend",
    );
  }
  const outcome = await runWithLocalStateOwner<HeldDeliveryResendOutcome>({
    method: "channels.held.resend",
    params: target,
    target: `held message ${id}`,
    recoveryCommand: `openclaw channels held show ${id}`,
    databaseEngine: "configured",
    runLocal: async ({ assertCurrent, signal }) => {
      const context = captureDeliveryQueueStateContext();
      const record = await recordHeldDeliveryResend(
        { id, queue: target.queue, revision: target.revision, by: target.actor },
        context,
        { assertCurrent, signal },
      );
      if (record.status !== "resent") {
        return { record };
      }
      const status = await readDeliveryQueueRowStatus(
        { queue: record.closure.resendQueue, id: record.closure.resendId },
        context,
      );
      return { record, delivery: { attempted: false, ...(status ? { status } : {}) } };
    },
  });
  const { record, delivery } = outcome;
  if (record.status !== "resent") {
    refuse(id, record, "Nothing was sent.");
  }
  if (options.json) {
    defaultRuntime.writeJson({
      warning: HELD_RESEND_WARNING,
      record: withoutMedia(record),
      delivery,
    });
    return;
  }
  const resendId = record.closure.resendId;
  defaultRuntime.log(
    record.repeated
      ? terminalText`Held message ${id} was already ${describeClosure(record.closure)}. Nothing new was sent.`
      : terminalText`${theme.success("Resent")} held message ${id} as new message ${resendId}.`,
  );
  if (record.skippedParts) {
    defaultRuntime.log(
      `Left out ${record.skippedParts} ${record.skippedParts === 1 ? "part" : "parts"} that the channel had confirmed.`,
    );
  }
  const status = delivery?.status;
  if (!delivery?.attempted && status === "pending") {
    defaultRuntime.log(
      terminalText`New message ${resendId} is queued. The Gateway sends it when it starts.`,
    );
  } else {
    defaultRuntime.log(terminalText`New message ${resendId}: ${describeDeliveryStatus(status)}.`);
  }
  if (status === "held") {
    defaultRuntime.log(terminalText`Inspect it with openclaw channels held show ${resendId}.`);
  }
}
