import { describe, expect, it } from "vitest";
import { buildAgentSystemPrompt } from "./system-prompt.js";

/**
 * docs/design/continue-work-signal-v2.md §3.4: the system-prompt continuation
 * section branches on tool availability to teach either the tool-path-first
 * path or the fallback-only path. A regression that inverts the branch would
 * teach agents the wrong path and ship green.
 */
describe("buildAgentSystemPrompt — continuation section branching", () => {
  const baseParams = {
    workspaceDir: "/tmp/openclaw",
  } as const;

  describe("continuationEnabled: true with continuation tools", () => {
    const prompt = buildAgentSystemPrompt({
      ...baseParams,
      continuationEnabled: true,
      toolNames: ["continue_work", "continue_delegate", "request_compaction"],
    });

    it("includes the continuation section header", () => {
      expect(prompt).toContain("## Continuation & Delegation");
      expect(prompt).toContain("### Self-elected turns");
      expect(prompt).toContain("### Delegated continuation");
      expect(prompt).toContain("### Context pressure");
    });

    it("teaches the `continue_work` tool first", () => {
      expect(prompt).toContain("`continue_work` tool");
      expect(prompt).toContain("structured `reason`");
      expect(prompt).toContain(
        "Use it for a next step you've chosen, not to wait or stand by; do not use it to idle or keep the session alive.",
      );
    });

    it("mentions brackets only as fallback for continue_work", () => {
      expect(prompt).toContain("Fallback bracket syntax remains available: CONTINUE_WORK");
    });

    it("teaches the `continue_delegate` tool", () => {
      expect(prompt).toContain("`continue_delegate` tool");
      expect(prompt).toContain("background sub-agents");
      expect(prompt).toContain(
        "The typed `continue_delegate` tool can carry inline attachments into its new child workspace.",
      );
      expect(prompt.split("## Continuation & Delegation")[1]).not.toMatch(
        /sessions_spawn|sessions_yield/,
      );
    });

    it("leads with the wake model and drops RFC jargon", () => {
      expect(prompt).toContain("### How you wake");
      expect(prompt).toContain("can choose this session's next turn");
      expect(prompt).toContain(
        "A delegate can elect its own continue_work turns or further delegates",
      );
      expect(prompt).toContain("fan out to chain ancestors");
      expect(prompt).toContain(
        "You run when an inbound message arrives, a scheduled automation fires, a background command you started exits with a wake, or a continuation you armed wakes you.",
      );
      // #1593 revision 2, with three turn controls and no sessions_yield (the renderer drops blank lines).
      expect(prompt).toContain(
        [
          "### How you wake",
          "You control your own turn cycle: `continue_work`, `continue_delegate`, `request_compaction` are how.",
          "You can choose this session's next turn yourself: right after this reply, or minutes or hours later. No human prompt or external scheduler is required.",
          "You run when an inbound message arrives, a scheduled automation fires, a background command you started exits with a wake, or a continuation you armed wakes you.",
          "- Your own next turn, for concrete work left in this session: `continue_work` (or CONTINUE_WORK). Each call requests one future turn; call it several times to request several, each with its own delay. A cap may refuse a request when this reply ends.",
          "- Work that should run beside you or later: `continue_delegate`. Its effective return mode controls whether the receiving session wakes; normal inherits a silent or silent-wake parent's return policy. The receiving turn's reply follows its delivery policy.",
          "Before you end a turn with unfinished work you own, do it now, arm its next turn, or delegate it. If you end without arming a continuation, unfinished work won't schedule its own next turn; an inbound message or automation can still wake you.",
          "Each woken turn can arm the next, up to the chain limit its wake shows (Turn 3/10); a message or heartbeat starts a fresh count. Four idle woken turns in a row, each within five minutes of the last, drop the next wake; a turn is idle when it has no visible reply and does nothing but re-arm, yield, or read or react to messages.",
          "A wake that starts a new turn uses one hop, and its tokens count toward the chain's cost cap. A wake due during an active turn folds into that turn instead.",
          "A turn you armed opens with `[continuation:wake]` and quotes your reason. If it comes due while you are mid-turn, it arrives in that turn as a `[system:continuation-note]` instead: your own earlier step, so check it still holds, then do it or arm it again.",
          "### Self-elected turns",
        ].join("\n"),
      );
      expect(prompt).toContain("Space the wakes to fit the chain limit.");
      expect(prompt).not.toMatch(
        /nothing else wakes you|wakes you only|only silent-wake|generation cycle/,
      );
      // The fold note details only the newest five reasons, so the prompt never says it quotes one.
      expect(prompt).not.toMatch(/continuation-note\][^.]*reason/);
      expect(prompt.indexOf("### How you wake")).toBeLessThan(
        prompt.indexOf("### Self-elected turns"),
      );
      expect(prompt).not.toContain("(a)-shape");
      expect(prompt).not.toContain("session-delivery-queue substrate");
      expect(prompt).not.toContain("broadcast/publish-stream");
    });

    it("teaches the `request_compaction` tool", () => {
      expect(prompt).toContain("`request_compaction`");
      expect(prompt).toContain("post-compaction shards as a bounded handoff for working state.");
    });

    it("says which return modes wake and which post, before the compaction section", () => {
      expect(prompt).toContain(
        [
          "How the result comes back (`mode`): the effective mode controls whether the receiving session wakes (you, by default). Its delivery policy decides what is posted.",
          '  "silent-wake" — wakes the receiving session with the result. Its reply may post through that turn\'s delivery path, even with the default return target.',
          '  "normal" (default) — wakes you with the result, or joins your running turn. Under a silent or silent-wake parent, explicit or omitted normal inherits that parent\'s return policy.',
          '  "silent" — does not wake you and is not posted; you see the result on your next turn.',
          '  "post-compaction" — starts when this session compacts, then wakes the session after it, like silent-wake.',
        ].join("\n"),
      );
      const compaction = prompt.indexOf("### Compaction");
      expect(prompt.indexOf("can carry inline attachments")).toBeLessThan(compaction);
      expect(prompt.indexOf("delegate scheduling when `continue_delegate` already")).toBeLessThan(
        compaction,
      );
      expect(prompt).not.toContain("when you need:");
    });

    it("does NOT present the bracket syntax as the primary path", () => {
      expect(prompt).not.toContain("End your response with CONTINUE_WORK to request");
      expect(prompt).not.toContain(
        "End your response with [[CONTINUE_DELEGATE: task description]]",
      );
    });
  });

  describe("continuationEnabled: true without continuation tools", () => {
    const prompt = buildAgentSystemPrompt({
      ...baseParams,
      continuationEnabled: true,
      toolNames: [],
    });

    it("includes the continuation section header", () => {
      expect(prompt).toContain("## Continuation & Delegation");
    });

    it("teaches bracket syntax for self-elected turns", () => {
      expect(prompt).toContain("End your response with CONTINUE_WORK to request another turn");
      expect(prompt).toContain("CONTINUE_WORK:30");
    });

    it("teaches bracket syntax for delegation", () => {
      expect(prompt).toContain("End your response with [[CONTINUE_DELEGATE: task description]]");
      expect(prompt).toContain("[[CONTINUE_DELEGATE: task +30s | silent-wake]]");
      expect(prompt).toContain(
        "Bracket syntax cannot carry attachment blobs; reference an existing workspace file instead.",
      );
    });

    it("does NOT present `continue_work` as a tool", () => {
      expect(prompt).not.toContain("`continue_work` tool");
      expect(prompt).not.toContain("Fallback bracket syntax remains available");
    });

    it("does NOT present `continue_delegate` as a tool", () => {
      expect(prompt).not.toContain("`continue_delegate` tool");
    });

    it("does NOT teach `request_compaction` when the tool is absent", () => {
      expect(prompt).not.toContain("Use `request_compaction` to trigger compaction");
    });
  });

  describe("continuationEnabled: true with only some continuation tools", () => {
    it("teaches continue_work as a tool but continue_delegate as brackets when only continue_work is available", () => {
      const prompt = buildAgentSystemPrompt({
        ...baseParams,
        continuationEnabled: true,
        toolNames: ["continue_work"],
      });

      expect(prompt).toContain("`continue_work` tool");
      expect(prompt).toContain("End your response with [[CONTINUE_DELEGATE: task description]]");
      expect(prompt).toContain(
        "Bracket syntax cannot carry attachment blobs; reference an existing workspace file instead.",
      );
      expect(prompt).not.toContain("`continue_delegate` tool");
      expect(prompt).not.toContain("Use `request_compaction` to trigger compaction");
    });

    it("teaches continue_delegate as a tool but continue_work as brackets when only continue_delegate is available", () => {
      const prompt = buildAgentSystemPrompt({
        ...baseParams,
        continuationEnabled: true,
        toolNames: ["continue_delegate"],
      });

      expect(prompt).toContain("End your response with CONTINUE_WORK to request another turn");
      expect(prompt).toContain("`continue_delegate` tool");
      expect(prompt).toContain(
        "The typed `continue_delegate` tool can carry inline attachments into its new child workspace.",
      );
      expect(prompt).not.toContain("`continue_work` tool");
    });
  });

  describe("continuationEnabled: false", () => {
    const prompt = buildAgentSystemPrompt({
      ...baseParams,
      continuationEnabled: false,
      toolNames: ["continue_work", "continue_delegate", "request_compaction"],
    });

    it("omits the continuation section entirely", () => {
      expect(prompt).not.toContain("## Continuation & Delegation");
      expect(prompt).not.toContain("### Self-elected turns");
      expect(prompt).not.toContain("### Delegated continuation");
    });

    it("does not mention continuation tools even when toolNames includes them", () => {
      // Tools may still appear in the unrelated tools-listing section, but the
      // continuation teaching narrative must be absent.
      expect(prompt).not.toContain("Use `continue_work`");
      expect(prompt).not.toContain("Use `continue_delegate` for background");
    });
  });

  describe("continuationEnabled omitted (default)", () => {
    it("omits the continuation section by default", () => {
      const prompt = buildAgentSystemPrompt({
        ...baseParams,
        toolNames: ["continue_work", "continue_delegate"],
      });

      expect(prompt).not.toContain("## Continuation & Delegation");
    });
  });

  describe("prompt-cache stability", () => {
    it("produces byte-identical output across repeated calls with the same inputs (tool path)", () => {
      const params = {
        ...baseParams,
        continuationEnabled: true,
        toolNames: ["continue_work", "continue_delegate", "request_compaction"],
      };

      const a = buildAgentSystemPrompt(params);
      const b = buildAgentSystemPrompt(params);
      const c = buildAgentSystemPrompt(params);

      expect(b).toBe(a);
      expect(c).toBe(a);
    });

    it("produces byte-identical output across repeated calls with the same inputs (bracket path)", () => {
      const params = {
        ...baseParams,
        continuationEnabled: true,
        toolNames: [],
      };

      const a = buildAgentSystemPrompt(params);
      const b = buildAgentSystemPrompt(params);

      expect(b).toBe(a);
    });

    it("produces different output when toolNames presence flips (cache invalidation expected)", () => {
      const withTools = buildAgentSystemPrompt({
        ...baseParams,
        continuationEnabled: true,
        toolNames: ["continue_work", "continue_delegate", "request_compaction"],
      });
      const withoutTools = buildAgentSystemPrompt({
        ...baseParams,
        continuationEnabled: true,
        toolNames: [],
      });

      expect(withoutTools).not.toBe(withTools);
    });

    it("produces different output when continuationEnabled flips", () => {
      const enabled = buildAgentSystemPrompt({
        ...baseParams,
        continuationEnabled: true,
        toolNames: [],
      });
      const disabled = buildAgentSystemPrompt({
        ...baseParams,
        continuationEnabled: false,
        toolNames: [],
      });

      expect(disabled).not.toBe(enabled);
    });
  });

  describe("turn-cycle line", () => {
    const render = (toolNames: string[]) =>
      buildAgentSystemPrompt({ ...baseParams, continuationEnabled: true, toolNames });
    it("omits the line when no turn control is exposed", () => {
      expect(render([])).not.toContain("You control your own turn cycle:");
    });
    it("names a single control with is", () => {
      expect(render(["continue_work"])).toContain(
        "You control your own turn cycle: `continue_work` is how.",
      );
    });
    it("names every exposed control with are", () => {
      expect(render(["continue_work", "continue_delegate", "request_compaction"])).toContain(
        "You control your own turn cycle: `continue_work`, `continue_delegate`, `request_compaction` are how.",
      );
    });
  });

  // Cron, toolsAllow-capped (the room heartbeat) and sub-agent runs get the minimal prompt.
  describe("minimal prompt", () => {
    const render = (toolNames: string[], promptMode?: "minimal") =>
      buildAgentSystemPrompt({ ...baseParams, continuationEnabled: true, toolNames, promptMode });
    const wakeBlock = (prompt: string) =>
      prompt.slice(prompt.indexOf("### How you wake"), prompt.indexOf("\n### Self-elected turns"));

    it("carries the full prompt's wake lines when a turn control is callable", () => {
      const prompt = render(["continue_work"], "minimal");
      const wake = wakeBlock(render(["continue_work"]));
      expect(wake).toContain("You control your own turn cycle: `continue_work` is how.");
      expect(prompt).toContain(`## Continuation & Delegation\n${wake}\n## Chain Delegation`);
      expect(prompt).not.toContain("### Self-elected turns");
    });

    it("keeps only the chain-delegation fallback when no turn control is callable", () => {
      const prompt = render([], "minimal");
      expect(prompt).toContain("## Chain Delegation");
      expect(prompt).not.toContain("### How you wake");
    });

    it("gives a room heartbeat the wake modes, the chain's bounds and the sender's view (#1593)", () => {
      const prompt = render(["continue_work", "continue_delegate"], "minimal");
      for (const phrase of [
        "Each call requests one future turn",
        "Its effective return mode controls whether the receiving session wakes",
        "up to the chain limit its wake shows",
        "Four idle woken turns in a row",
        "`[continuation:wake]`",
        "`[system:continuation-note]`",
        "wakes the session that sent it",
      ]) {
        expect(prompt).toContain(phrase);
      }
      expect(prompt).not.toMatch(/triggers parent turn|your branch keeps working/);
      expect(render([], "minimal")).not.toMatch(/triggers parent turn|your branch keeps working/);
    });

    it("promises several armed turns only where the continue_work tool can arm them", () => {
      expect(render(["continue_delegate"], "minimal")).not.toContain(
        "Each call requests one future turn",
      );
      expect(render(["continue_delegate"])).not.toContain("Each call requests one future turn");
      expect(render([])).not.toContain("Each call requests one future turn");
    });

    it("names continue_delegate as a wake control only where that tool is callable (#1604)", () => {
      const line = "- Work that should run beside you or later: `continue_delegate`.";
      for (const promptMode of [undefined, "minimal"] as const) {
        expect(render(["continue_work"], promptMode)).not.toContain(line);
        expect(render(["continue_work", "continue_delegate"], promptMode)).toContain(line);
      }
      expect(render(["continue_work"])).toContain("red, fix it; green, report and stop.");
      expect(render(["continue_work", "continue_delegate"])).toContain(
        'red, fix it or delegate the fix with `mode: "silent-wake"`; green',
      );
    });
  });

  describe("## Tooling list", () => {
    const work =
      "- continue_work: Take your own next turn, now or after a delay; no message needed.";
    const delegate =
      "- continue_delegate: Run bounded work beside you; its result returns to you (`silent-wake` wakes you).";
    const toolLines = (toolNames: string[], promptMode?: "minimal") =>
      buildAgentSystemPrompt({ ...baseParams, continuationEnabled: true, toolNames, promptMode })
        .split("Tools policy-filtered. Names case-sensitive; call exact.\n")[1]
        ?.split("\nThe AGENTS.md Tools section guides usage")[0]
        ?.split("\n");

    it.each([undefined, "minimal"] as const)(
      "gives both core slots beside sessions_yield (promptMode %s)",
      (promptMode) => {
        // Shuffled input: the renderer owns core order and alphabetical extras.
        const names = "zeta_x continue_delegate subagents continue_work sessions_yield alpha_x";
        expect(toolLines(names.split(" "), promptMode)).toEqual([
          "- sessions_yield: End turn; await subagent events",
          work,
          delegate,
          "- subagents: Subagent status/cancel",
          "- alpha_x",
          "- zeta_x",
        ]);
      },
    );

    it("omits an unavailable tool and its summary", () => {
      expect(toolLines(["continue_work", "sessions_yield"])).toEqual([
        "- sessions_yield: End turn; await subagent events",
        work,
      ]);
      expect(toolLines(["continue_delegate"])).toEqual([delegate]);
    });
  });
});
