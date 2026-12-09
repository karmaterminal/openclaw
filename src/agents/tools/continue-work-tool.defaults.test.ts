import { afterEach, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { createContinueWorkTool } from "./continue-work-tool.js";

// mock-isolation: This turn has no Gateway requester; the tool still uses the real config owner.
vi.mock("../../gateway/server-plugin-in-process-authority.js", () => ({
  captureOperatorToolGatewayContinuationContext: () => undefined,
}));

afterEach(() => clearRuntimeConfigSnapshot());

it("returns the actual one-hour delay promised by the unconfigured continue_work tool", async () => {
  setRuntimeConfigSnapshot({});
  const requestContinuation = vi.fn();
  const tool = createContinueWorkTool({ agentSessionKey: "agent:main:test", requestContinuation });

  const receipt = (await tool.execute("hour", { reason: "read the receipt", delaySeconds: 3600 }))
    ?.details;

  expect(receipt).toMatchObject({ delaySeconds: 3600 });
  expect(receipt).toMatchObject({ status: "elected" });
  expect(requestContinuation).toHaveBeenCalledWith({
    reason: "read the receipt",
    delaySeconds: 3600,
  });
});
