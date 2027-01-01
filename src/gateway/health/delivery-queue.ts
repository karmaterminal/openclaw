import {
  countChannelIngressQueueHealth,
  type ChannelIngressQueueHealth,
} from "../../channels/message/ingress-queue-health.js";
import {
  captureDeliveryQueueStateContext,
  countFailedDeliveryQueueEntries,
  type DeliveryQueueStateContext,
} from "../../infra/delivery-queue-sqlite.js";
import { isDiagnosticFlagEnabled } from "../../infra/diagnostic-flags.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { countHeldDeliveries } from "../../infra/outbound/held-deliveries.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { HealthSummary } from "./types.js";

const healthLog = createSubsystemLogger("health");

function logQueueHealthReadFailure(message: string, error: unknown): void {
  if (isDiagnosticFlagEnabled("health")) {
    healthLog.info(message, { error: formatErrorMessage(error) });
  }
}

async function readQueueHealth<T>(
  message: string,
  read: () => T | Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    logQueueHealthReadFailure(message, error);
    return fallback;
  }
}

type HeldDeliveryHealth = NonNullable<NonNullable<HealthSummary["deliveryQueues"]>["held"]>;
type DeliveryQueueHealthContext = { stateContext: DeliveryQueueStateContext } | { error: unknown };

export function captureDeliveryQueueHealthContext(): DeliveryQueueHealthContext {
  try {
    return { stateContext: captureDeliveryQueueStateContext() };
  } catch (error) {
    return { error };
  }
}

export async function buildDeliveryQueueHealthSummary(
  context: DeliveryQueueHealthContext = captureDeliveryQueueHealthContext(),
): Promise<NonNullable<HealthSummary["deliveryQueues"]>> {
  const stateContext = "stateContext" in context ? context.stateContext : undefined;
  const [failed, held, ingress] = await Promise.all([
    readQueueHealth(
      "outbound delivery queue health read failed",
      () => {
        if ("error" in context) {
          throw context.error;
        }
        return countFailedDeliveryQueueEntries(undefined, context.stateContext);
      },
      [],
    ),
    readQueueHealth<HeldDeliveryHealth>(
      "held delivery health read failed",
      async () => {
        if ("error" in context) {
          throw context.error;
        }
        return { state: "ok", ...(await countHeldDeliveries(context.stateContext)) };
      },
      { state: "unavailable" },
    ),
    readQueueHealth<ChannelIngressQueueHealth>(
      "channel ingress queue health read failed",
      () => countChannelIngressQueueHealth(stateContext?.stateDir, stateContext?.workerContext),
      { failed: [], pressure: [] },
    ),
  ]);
  if (ingress.errors?.failed) {
    logQueueHealthReadFailure(
      "channel ingress failed queue health read failed",
      ingress.errors.failed,
    );
  }
  if (ingress.errors?.pressure) {
    logQueueHealthReadFailure(
      "channel ingress pressure health read failed",
      ingress.errors.pressure,
    );
  }
  const { failed: ingressFailed, pressure: ingressPressure } = ingress;

  return {
    failed,
    held,
    ...(ingressFailed.length > 0 ? { ingressFailed } : {}),
    ...(ingressPressure.length > 0 ? { ingressPressure } : {}),
  };
}
