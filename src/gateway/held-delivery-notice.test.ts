import { afterEach, expect, it, vi } from "vitest";
import * as heldDeliveries from "../infra/outbound/held-deliveries.js";
import { logHeldDeliveries } from "./held-delivery-notice.js";

afterEach(() => vi.restoreAllMocks());

it.each([
  ["nothing is held", { count: 0 }, []],
  [
    "deliveries are held",
    { count: 2, oldestQueuedAt: Date.now() - 2 * 24 * 60 * 60_000 },
    [
      "held deliveries: 2, not sent again automatically; oldest queued 2d ago. List them with: openclaw channels held-deliveries list",
    ],
  ],
  [
    "the count fails",
    new Error("private detail"),
    ["held deliveries could not be counted. Check with: openclaw channels held-deliveries list"],
  ],
])("logs the right line when %s", async (_name, result, expected) => {
  const count = vi.spyOn(heldDeliveries, "countHeldDeliveries");
  if (result instanceof Error) {
    count.mockRejectedValue(result);
  } else {
    count.mockResolvedValue(result);
  }
  const warn = vi.fn();
  await logHeldDeliveries({ warn });
  expect(warn.mock.calls.map(([line]) => line)).toEqual(expected);
});
