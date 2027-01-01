import {
  validateChannelsHeldCloseParams,
  validateChannelsHeldDeleteParams,
  validateChannelsHeldResendParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { captureDeliveryQueueStateContext } from "../../infra/delivery-queue-state-context.js";
import {
  closeHeldDelivery,
  deleteHeldDelivery,
  recordHeldDeliveryResend,
  type HeldDeliveryResendOutcome,
} from "../../infra/outbound/held-delivery-actions.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runWithGatewayIndependentRootWorkAdmission } from "../../process/gateway-work-admission.js";
import { waitForContinuationBootFenceReady } from "../../state/continuation-settlement-boot.js";
import {
  captureLocalStateMutationGuard,
  localStateOwnerChangedError,
} from "./local-state-owner.js";
import { respondUnavailableOnThrow } from "./response.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayMethod } from "./validation.js";

const log = createSubsystemLogger("gateway/channels-held");

type HeldTargetParams = {
  id: string;
  queue?: string;
  revision: string;
  actor: string;
  expectedOwnerId: string;
};

function heldTarget(params: HeldTargetParams) {
  return {
    id: params.id,
    ...(params.queue === undefined ? {} : { queue: params.queue }),
    revision: params.revision,
    by: params.actor,
  };
}

async function withOwner(
  opts: GatewayRequestHandlerOptions & { params: HeldTargetParams },
  run: (assertCurrent: () => void) => Promise<unknown>,
): Promise<void> {
  let assertCurrent: () => void;
  try {
    assertCurrent = captureLocalStateMutationGuard(opts.params.expectedOwnerId, opts);
  } catch (error) {
    opts.respond(false, undefined, localStateOwnerChangedError(error));
    return;
  }
  await respondUnavailableOnThrow(opts.respond, async () => {
    opts.respond(true, await run(assertCurrent), undefined);
  });
}

export const channelsHeldHandlers: GatewayRequestHandlers = {
  "channels.held.close": defineValidatedGatewayMethod(
    "channels.held.close",
    validateChannelsHeldCloseParams,
    (opts) =>
      withOwner(opts, (assertCurrent) =>
        closeHeldDelivery(
          { ...heldTarget(opts.params), note: opts.params.note },
          captureDeliveryQueueStateContext(),
          { assertCurrent, signal: opts.signal },
        ),
      ),
  ),
  "channels.held.delete": defineValidatedGatewayMethod(
    "channels.held.delete",
    validateChannelsHeldDeleteParams,
    (opts) =>
      withOwner(opts, (assertCurrent) =>
        deleteHeldDelivery(heldTarget(opts.params), captureDeliveryQueueStateContext(), {
          assertCurrent,
          signal: opts.signal,
        }),
      ),
  ),
  "channels.held.resend": defineValidatedGatewayMethod(
    "channels.held.resend",
    validateChannelsHeldResendParams,
    (opts) =>
      withOwner(opts, async (assertCurrent): Promise<HeldDeliveryResendOutcome> => {
        const context = captureDeliveryQueueStateContext();
        const record = await recordHeldDeliveryResend(heldTarget(opts.params), context, {
          assertCurrent,
          signal: opts.signal,
        });
        if (record.status !== "resent") {
          return { record };
        }
        const resend = { queue: record.closure.resendQueue, id: record.closure.resendId };
        const status = await runWithGatewayIndependentRootWorkAdmission(async () => {
          await waitForContinuationBootFenceReady();
          const [{ sendHeldDeliveryResend }, { deliverOutboundPayloadsInternal }] =
            await Promise.all([
              import("../../infra/outbound/held-delivery-resend.js"),
              import("../../infra/outbound/deliver.js"),
            ]);
          return await sendHeldDeliveryResend(
            {
              cfg: opts.context.getRuntimeConfig(),
              log,
              deliver: deliverOutboundPayloadsInternal,
              resend,
            },
            deliverOutboundPayloadsInternal,
            context,
          );
        }, "channels.held.resend");
        return { record, delivery: { attempted: true, ...(status ? { status } : {}) } };
      }),
  ),
};
