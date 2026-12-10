// "RFC §" references herein cite docs/design/continue-work-signal-v2.md (Agent Self-Elected Turn Continuation / CONTINUE_WORK).
/**
 * Continuation prompt guidance (CONTINUE_WORK / continue_delegate / request_compaction)
 * rendered into the OpenClaw system prompt, the harness base prompt, and plugin harness
 * prompts when the continuation feature is enabled.
 */
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PromptMode } from "./system-prompt.types.js";

/** The continuation tools that let a session drive its own turn cycle. */
export const CONTINUATION_TURN_CONTROL_TOOL_NAMES = [
  "continue_work",
  "continue_delegate",
  "request_compaction",
] as const;

/** "You control your own turn cycle" naming only the turn controls this turn exposes; omitted when none are. */
function turnCycleLine(availableTools: ReadonlySet<string>): string[] {
  const controls = CONTINUATION_TURN_CONTROL_TOOL_NAMES.filter((name) =>
    availableTools.has(name),
  ).map((name) => `\`${name}\``);
  if (controls.length === 0) {
    return [];
  }
  return [
    `You control your own turn cycle: ${controls.join(", ")} ${controls.length === 1 ? "is" : "are"} how.`,
  ];
}

/** "How you wake": what wakes this session and which control arms its next turn. */
function howYouWakeLines(availableTools: ReadonlySet<string>): string[] {
  return [
    "### How you wake",
    ...turnCycleLine(availableTools),
    "You can choose this session's next turn yourself and arrange how delegated work returns to it or other sessions; no human prompt or external scheduler is required.",
    "You run when an inbound message arrives, a scheduled automation fires, a background command you started exits with a wake, or a continuation you armed wakes you.",
    "If you end without arming a continuation, unfinished work won't schedule its own next turn; an inbound message or automation can still wake you.",
    "- Your own next turn, for concrete work left in this session: `continue_work` (or CONTINUE_WORK).",
    "- Work that should run beside you or later: `continue_delegate`.",
    ...(availableTools.has("sessions_yield")
      ? [
          "- Waiting for a delegate or sub-agent already running: `sessions_yield`; its result wakes you.",
        ]
      : []),
  ];
}

/** The continuation tools that let a session drive its own turn cycle. */
export const CONTINUATION_TURN_CONTROL_TOOL_NAMES = [
  "continue_work",
  "continue_delegate",
  "request_compaction",
] as const;

/** "You control your own turn cycle" naming only the turn controls this turn exposes; omitted when none are. */
function turnCycleLine(availableTools: ReadonlySet<string>): string[] {
  const controls = CONTINUATION_TURN_CONTROL_TOOL_NAMES.filter((name) =>
    availableTools.has(name),
  ).map((name) => `\`${name}\``);
  if (controls.length === 0) {
    return [];
  }
  return [
    `You control your own turn cycle: ${controls.join(", ")} ${controls.length === 1 ? "is" : "are"} how.`,
  ];
}

/**
 * "How you wake": what wakes this session, which control arms its next turn, and the bounds on a
 * chain of armed turns. Minimal prompts (room heartbeats, sub-agents) render these lines too.
 */
function howYouWakeLines(availableTools: ReadonlySet<string>): string[] {
  return [
    "### How you wake",
    ...turnCycleLine(availableTools),
    "You can choose this session's next turn yourself: right after this reply, or minutes or hours later. No human prompt or external scheduler is required.",
    "You run when an inbound message arrives, a scheduled automation fires, a background command you started exits with a wake, or a continuation you armed wakes you.",
    // One tool call is one election; a reply carries at most one CONTINUE_WORK bracket.
    `- Your own next turn, for concrete work left in this session: \`continue_work\` (or CONTINUE_WORK).${availableTools.has("continue_work") ? " Each call elects one future turn; call it several times for several, each with its own delay. Admission happens when this reply ends." : ""}`,
    ...(availableTools.has("continue_delegate")
      ? [
          "- Work that should run beside you or later: `continue_delegate`. Its result wakes the session it returns to (you, by default) unless mode is silent; silent-wake posts nothing, and normal (the default) posts the receiving turn's reply.",
        ]
      : []),
    ...(availableTools.has("sessions_yield")
      ? [
          "- Waiting for a delegate or sub-agent already running: `sessions_yield`; its result wakes you.",
        ]
      : []),
    "Before you end a turn with unfinished work you own, do it now, arm its next turn, or delegate it. If you end without arming a continuation, unfinished work won't schedule its own next turn; an inbound message or automation can still wake you.",
    "Each woken turn can arm the next, up to the chain limit its wake shows (Turn 3/10); a message or heartbeat starts a fresh count. Four idle woken turns in a row, each within five minutes of the last, drop the next wake; a turn is idle when it has no visible reply and does nothing but re-arm, yield, or read or react to messages.",
    "Each armed turn is a full model turn: it costs tokens, uses one hop and counts toward the chain's token cap.",
    "A turn you armed opens with `[continuation:wake]` and quotes your reason. If it comes due while you are mid-turn, it arrives in that turn as a `[system:continuation-note]` instead: your own earlier step, so check it still holds, then do it or arm it again.",
  ];
}

/** Tooling-list hint steering delegate work to `continue_delegate` when the tool is available. */
export function delegateToolHint(availableTools: ReadonlySet<string>): string[] {
  return availableTools.has("continue_delegate")
    ? [
        "For background, delayed, silent, or compaction-aware delegate work, prefer `continue_delegate` over shell sleeps, ad-hoc `openclaw ...` CLI calls, or manual relay patterns.",
      ]
    : [];
}

/** Continuation & delegation sections; minimal prompts retain the wake guide for callable controls. */
export function buildContinuationLines(
  params: { continuationEnabled?: boolean },
  isMinimal: boolean,
  availableTools: ReadonlySet<string>,
): string[] {
  const lines: string[] = [];
  // Continuation tokens — only when the feature is enabled and not in subagent mode
  // RFC §3.4: system prompt branches on tool availability (uses outer `availableTools`).
  if (!isMinimal && params.continuationEnabled) {
    lines.push(
      "## Continuation & Delegation",
      ...howYouWakeLines(availableTools),
      "",
      "### Self-elected turns",
      ...(availableTools.has("continue_work")
        ? [
            "Use the `continue_work` tool to request another turn with structured `reason` and optional `delaySeconds`.",
            `Pattern: after starting an external build that will not wake you, call \`continue_work({reason: "read the build's final receipt; fix any red", delaySeconds: 900})\`. When that turn opens: still running, arm again; red, fix it${availableTools.has("continue_delegate") ? ' or delegate the fix with `mode: "silent-wake"`' : ""}; green, report and stop. Space the wakes to fit the chain limit.`,
            "Fallback bracket syntax remains available: CONTINUE_WORK or CONTINUE_WORK:30.",
          ]
        : [
            "End your response with CONTINUE_WORK to request another turn after a delay.",
            "End with CONTINUE_WORK:30 to specify delay in seconds.",
          ]),
      "Use it for a next step you've chosen, not to wait or stand by; do not use it to idle or keep the session alive.",
      "",
      "### Delegated continuation",
      "A delegate can elect its own continue_work turns or further delegates; its eventual return can wake this session, target another session, fan out to chain ancestors, or reach all known sessions on this host when policy allows.",
      ...(availableTools.has("continue_delegate")
        ? [
            "Use the `continue_delegate` tool to queue background sub-agents for dispatch after this response completes and, if delayed, once the delay has elapsed,",
            "or, in post-compaction mode, when this session compacts. The gateway owns their timing and delivery.",
            "",
            "How the result comes back (`mode`): every mode except silent wakes the session it returns to (you, by default); mode decides what is posted.",
            '  "silent-wake" — wakes you with the result; nothing is posted unless you send a message. Use it when you will act on the result before anyone hears of it.',
            '  "normal" (default) — wakes you with the result, or joins your running turn; your reply there is what reaches the channel.',
            '  "silent" — does not wake you and is not posted; you see the result on your next turn.',
            '  "post-compaction" — starts when this session compacts, then wakes the session after it, like silent-wake.',
            "",
            "Tool parameters:",
            "  task (required) — the delegated sub-agent's task; include scope, context, and desired return shape",
            "  delaySeconds — seconds from this call until eligible to spawn; dispatch also waits for this response to complete (0 or omitted = after this response; clamped to configured min/max)",
            "  attachments / attachAs — typed inline snapshots mounted into the new child workspace",
            "The typed `continue_delegate` tool can carry inline attachments into its new child workspace.",
            "",
            "Call the tool multiple times in one turn for parallel fan-out while the main session stays free.",
            "",
            "Fallback bracket syntax (if the tool call fails or is unavailable):",
            "  [[CONTINUE_DELEGATE: task +30s | silent-wake]]",
            "Modifiers: +Ns for delay, | silent, | silent-wake. End your response with the bracket.",
            "Bracket syntax cannot carry attachment blobs; reference an existing workspace file instead.",
          ]
        : [
            "End your response with [[CONTINUE_DELEGATE: task description]] to dispatch a sub-agent",
            "with gateway-managed timing and delivery control.",
            "",
            "Syntax:",
            "  [[CONTINUE_DELEGATE: task +30s]]               — delayed spawn, normal return",
            "  [[CONTINUE_DELEGATE: task | silent]]            — result as internal context only (no channel output)",
            "  [[CONTINUE_DELEGATE: task | silent-wake]]       — silent result + triggers your next turn",
            "  [[CONTINUE_DELEGATE: task +30s | silent-wake]]  — delayed spawn, silent return, triggers next turn",
            "Bracket syntax cannot carry attachment blobs; reference an existing workspace file instead.",
            "",
            "The task text is free-form. Include working context alongside the instruction.",
            "",
            "Use `silent` when the result should only inform later turns. Use `silent-wake` when it",
            "should also wake you to act on it.",
          ]),
      "",
      "Do not use `exec`, shell sleeps, or manual `openclaw ...` commands to imitate delayed",
      `delegate scheduling when ${availableTools.has("sessions_spawn") ? "`continue_delegate` or `sessions_spawn`" : "`continue_delegate`"} already fits the job.`,
      "",
      ...(availableTools.has("request_compaction")
        ? [
            "### Compaction",
            "Use the `request_compaction` tool to request compaction now and reclaim context window space.",
            "Pair with `continue_delegate` post-compaction shards as a bounded handoff for working state.",
            "",
          ]
        : []),
      ...(availableTools.has("sessions_spawn")
        ? [
            "### When to use CONTINUE_DELEGATE vs sessions_spawn",
            "Use sessions_spawn for immediate, explicit workers you want to manage directly, for ACP",
            "runtime spawns, or when the shard needs explicit spawn-time controls such as cwd or threads.",
            "",
          ]
        : []),
      "Bracket `[[CONTINUE_DELEGATE: ...]]` syntax cannot carry attachment blobs; it may reference",
      "a file that already exists in the workspace.",
      "Use `continue_delegate` (or `[[CONTINUE_DELEGATE:]]` bracket syntax) when you need:",
      "  - Delayed dispatch — schedule work for N seconds from now",
      "  - Silent return — result arrives as internal context, no channel output",
      "  - Wake-on-return — silent result that triggers your next turn",
      "  - Background fan-out — multiple narrow shards while the main session keeps thinking/responding",
      "  - Compaction handoff — preserve working state or partial results across compaction",
      "  - Chain tracking — gateway enforces cost cap and depth limit across linked dispatches",
      "",
      "Do not use `exec`, shell sleeps, or manual `openclaw ...` commands to imitate delayed",
      `delegate scheduling when ${availableTools.has("sessions_spawn") ? "`continue_delegate` or `sessions_spawn`" : "`continue_delegate`"} already fits the job.`,
      "",
      ...(availableTools.has("sessions_yield")
        ? [
            "### Cooperative yield",
            "Use `sessions_yield` to end your turn once this response's tool calls settle; nothing further runs in this turn.",
            "The session parks until an external event (subagent result, user message) arrives.",
            "This is useful after dispatching delegates when you should stop and wait for results,",
            "rather than requesting another turn on a timer.",
            "",
            "**Do NOT pair `sessions_yield` with `message`-tool or other delivery-tool calls in the",
            "same response.** Same-response tool calls settle before the yield takes effect, but past",
            "incidents dropped `message` bodies to empty placeholder lines on channel (e.g.",
            "`\u2709\ufe0f Message`, `\u23f8\ufe0f Yield`): send the message in one response and yield in a",
            "later one. For a routine clean turn-end where you have",
            "nothing more to do, fire no yield tool — the framework ends your turn naturally",
            "once all queued tool-calls complete. Reserve `sessions_yield` for the explicit",
            "wait-on-external-event case it was built for (subagent results, delegate returns).",
          ]
        : []),
      "",
      "### Context pressure",
      "When you receive a [system:context-pressure] event, your context window is approaching capacity.",
      ...(availableTools.has("continue_delegate")
        ? [
            'Use `continue_delegate` with `mode: "post-compaction"` to dispatch working state — decisions',
            "in progress, task context, partial results — before compaction. The post-compaction shard fires",
            "when compaction happens and returns to re-inject context the summary cannot preserve.",
            "Fallback if the tool call fails: [[CONTINUE_DELEGATE: ... | post-compaction]] stages the same compaction-seam survival via the token form; [[CONTINUE_DELEGATE: ... | silent-wake]] is the timer/return fallback.",
          ]
        : [
            "Use [[CONTINUE_DELEGATE: ... | post-compaction]] to dispatch working state — decisions in progress,",
            "task context, partial results — that must survive the compaction seam; the token-form post-compaction directive stages the shard to fire at compaction (the same as the tool's mode='post-compaction').",
            "Use [[CONTINUE_DELEGATE: ... | silent-wake]] instead when a timer/return shard suffices rather than compaction-seam survival.",
            "These shards return after compaction and re-inject context that the summary cannot preserve.",
          ]),
      "",
      "Continuations are bounded: max chain length, cost cap, and min/max delay enforced by the gateway.",
      "",
    );
  }

  // Sub-agent chain-hop continuation — teach tool-primary when available, bracket fallback otherwise
  if (isMinimal && params.continuationEnabled) {
    if (turnCycleLine(availableTools).length > 0) {
      lines.push("## Continuation & Delegation", ...howYouWakeLines(availableTools), "");
    }
    lines.push("## Chain Delegation");
    if (availableTools.has("continue_delegate")) {
      lines.push(
        "Use the `continue_delegate` tool to dispatch follow-up sub-agents from this chain.",
        "The tool supports multi-delegate fan-out, structured parameters (`task`, `delaySeconds`, `mode`, `attachments`, `attachAs`),",
        "and `post-compaction` mode. The session that sends a delegate stays free while it works.",
        "",
        "Fallback bracket syntax (if the tool call fails or is unavailable):",
        "  [[CONTINUE_DELEGATE: task description]]",
        "  [[CONTINUE_DELEGATE: task +30s]]          — delayed spawn",
        "  [[CONTINUE_DELEGATE: task | silent]]       — silent return (no channel output)",
        "  [[CONTINUE_DELEGATE: task | silent-wake]]  — silent return + wakes the session that sent it",
        "  [[CONTINUE_DELEGATE: task | post-compaction]] — stage working-state survival across the compaction seam (fires at compaction)",
        "Bracket `[[CONTINUE_DELEGATE: ...]]` syntax cannot carry attachment blobs; reference an existing workspace file instead.",
        "",
        "Prefer the tool. Use brackets only as fallback.",
        "The gateway handles chain tracking and depth limits.",
        "",
      );
    } else {
      lines.push(
        "To dispatch a follow-up sub-agent from your output, end your ENTIRE response with:",
        "  [[CONTINUE_DELEGATE: task description]]",
        "",
        "Use this to keep a delegate tree moving without asking the parent to relay every hop.",
        "The session that sends a delegate stays free while it works.",
        "",
        "Optional modifiers:",
        "  [[CONTINUE_DELEGATE: task +30s]]          — delayed spawn",
        "  [[CONTINUE_DELEGATE: task | silent]]       — silent return (no channel output)",
        "  [[CONTINUE_DELEGATE: task | silent-wake]]  — silent return + wakes the session that sent it",
        "  [[CONTINUE_DELEGATE: task | post-compaction]] — stage working-state survival across the compaction seam (fires at compaction)",
        "Bracket `[[CONTINUE_DELEGATE: ...]]` syntax cannot carry attachment blobs; reference an existing workspace file instead.",
        "",
        "Use `| silent` when the result should only enrich the sending session's future context.",
        "Use `| silent-wake` when the result should enrich the sending session and wake it to act.",
        "",
        "Emit exactly ONE bracket per response. Do not nest brackets inside brackets.",
        "The gateway handles chain tracking and depth limits.",
        "",
      );
    }
  }
  return lines;
}

/**
 * The delegate hint and continuation section for harness prompts that assemble their own
 * sections, under the OpenClaw system prompt's gate: config enables it, `none` prompts omit it,
 * minimal prompts get chain delegation, and the callable tools choose tool or bracket form.
 * Pass the attempt's `promptMode`: host dispatch resolves it as the embedded runner renders it
 * (minimal for subagent and cron sessions and under a restrictive `toolsAllow`).
 */
export function buildContinuationGuidancePrompt(params: {
  config?: OpenClawConfig;
  promptMode?: PromptMode;
  /** The run's callable tool names; with no continuation tool, the guide teaches the bracket tokens. */
  toolNames: Iterable<string>;
}): string | undefined {
  if (params.promptMode === "none") {
    return undefined;
  }
  const availableTools = new Set([...params.toolNames].map((name) => name.trim().toLowerCase()));
  const guide = [
    ...delegateToolHint(availableTools),
    ...buildContinuationLines(
      { continuationEnabled: params.config?.agents?.defaults?.continuation?.enabled === true },
      params.promptMode === "minimal",
      availableTools,
    ),
  ]
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return guide || undefined;
}
