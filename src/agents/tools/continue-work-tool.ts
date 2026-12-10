import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import {
  clampDelayMs,
  resolveContinuationRuntimeConfig,
} from "../../auto-reply/continuation/config.js";
import type { ContinueWorkRequest } from "../../auto-reply/continuation/types.js";
import { captureOperatorToolGatewayContinuationContext } from "../../gateway/server-plugin-in-process-authority.js";
import { formatCurrentSpanContinuationTraceparent } from "../../infra/continuation-tracer.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readNumberParam, readToolStringParam, ToolInputError } from "./common.js";

const log = createSubsystemLogger("continuation/continue-work");

export type { ContinueWorkRequest } from "../../auto-reply/continuation/types.js";

const ContinueWorkToolSchema = Type.Object({
  reason: Type.String({
    description: "The next step you will take. Write it to stand alone: your woken turn quotes it.",
    maxLength: 1024,
  }),
  delaySeconds: Type.Optional(
    Type.Number({
      minimum: 0,
      description:
        "Seconds to wait before the next turn fires, counted from the end of this reply. 0 or omitted = right after this reply ends. " +
        "120 = two minutes later. Clamped to the configured range (up to five minutes by default); the receipt gives the delay actually used.",
    }),
  ),
});

type ContinueWorkToolOpts = {
  agentSessionKey?: string;
  requestContinuation: (request: ContinueWorkRequest) => void | Promise<void>;
};

export function createContinueWorkTool(opts: ContinueWorkToolOpts): AnyAgentTool {
  return {
    label: "Continuation",
    name: "continue_work",
    // Turn-lifecycle choice, like sessions_yield: the model must know it can arm
    // its own next turn without discovering the tool first, so Tool Search and
    // Code Mode never catalog it. Availability stays with the continuation gates.
    catalogMode: "direct-only",
    description: [
      "You control when your next turn happens: call continue_work to request your next turn in this same session, right after this reply or delaySeconds later. No one has to message you first.",
      "Each call requests one future turn; call it several times to request several (delaySeconds 0 and 120: one now, one two minutes later), subject to caps at turn end.",
      "Each woken turn can arm the next, up to the chain limit its wake shows (Turn 3/10); a message or heartbeat starts a fresh count. Four idle woken turns in a row, each within five minutes of the last, drop the next wake; a turn is idle when it has no visible reply and does nothing but re-arm, yield, or read or react to messages.",
      "Example, for an external build's final receipt that no background command will wake you for: continue_work({reason: \"read build 4612's final receipt; fix any red shard\", delaySeconds: 180}).",
      "Put the action you will take in reason, not just 'check later'; your woken turn quotes it.",
      "Before ending with unfinished work, do it now, arm its next turn, or hand a bounded independent part to an available delegation tool. An unarmed intention will not wake you by itself.",
      "Do not use continue_work to wait, yield, stand by, park, or keep the session alive with nothing chosen to do.",
      'A sub-agent already running will report back: wait for it with an available yield tool, not another continue_work; a delegate returning to this session with mode="silent-wake" wakes you itself.',
      'The receipt says "scheduled" and gives the delay actually used, but admission happens when this reply ends; a cap may leave the request unarmed.',
      "A turn with several requests may get a later count of capped elections; a single capped request gets no such notice. A refused request does not itself wake you.",
    ].join(" "),
    parameters: ContinueWorkToolSchema,
    execute: async (_toolCallId, args) => {
      if (!isRecord(args)) {
        throw new ToolInputError("continue_work arguments must be an object.");
      }
      const params = args;
      const sessionKey = opts.agentSessionKey;

      if (!sessionKey) {
        throw new ToolInputError(
          "continue_work requires an active session. Not available in sessionless contexts.",
        );
      }

      const reason = readToolStringParam(params, "reason", { required: true }).slice(0, 1024);
      const parsedDelaySeconds = readNumberParam(params, "delaySeconds", { strict: true });
      if (parsedDelaySeconds !== undefined && parsedDelaySeconds < 0) {
        throw new ToolInputError("delaySeconds must be a non-negative number.");
      }
      const delaySeconds = parsedDelaySeconds ?? 0;
      const traceparent = formatCurrentSpanContinuationTraceparent();
      const traceContextFields = traceparent ? { traceparent } : {};

      log.debug(
        `[continue_work:request] session=${sessionKey} delaySeconds=${delaySeconds} reason=${reason.slice(0, 80)}`,
      );
      const preparation = captureOperatorToolGatewayContinuationContext({ sessionKey });
      const captured = preparation ? await preparation : undefined;
      // No operator source means the existing system-event wake, not a borrowed
      // request-client lifetime. Only operator-owned work needs retained policy.
      const operatorContinuation = captured?.operatorAuthority ? captured : undefined;
      if (!operatorContinuation) {
        captured?.release();
      }
      try {
        await opts.requestContinuation({
          reason,
          delaySeconds,
          ...traceContextFields,
          ...(operatorContinuation ? { operatorContinuation } : {}),
        });
      } catch (error) {
        operatorContinuation?.release();
        throw error;
      }

      // Report the resolved delay (post-clamp) so the model knows when its
      // next turn will actually fire, not just the raw input value.
      const continuationConfig = resolveContinuationRuntimeConfig();
      const resolvedDelayMs = clampDelayMs(delaySeconds * 1000, continuationConfig);
      const resolvedDelaySeconds = Math.round(resolvedDelayMs / 1000);

      return jsonResult({
        status: "scheduled",
        delaySeconds: resolvedDelaySeconds,
        ...(resolvedDelaySeconds !== delaySeconds
          ? {
              note: `Requested ${delaySeconds}s, clamped to ${resolvedDelaySeconds}s by continuation config.`,
            }
          : {}),
      });
    },
  };
}
