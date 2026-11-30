import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activateWorkshopPluginForTest } from "../skills/test-support/workshop-plugin.test-support.js";
import { buildContinuationGuidancePrompt, delegateToolHint } from "./system-prompt-continuation.js";
import { buildAgentHarnessBasePrompt } from "./system-prompt-harness-base.js";
import { buildAgentSystemPrompt } from "./system-prompt.js";

const toolNames = ["exec", "openclaw", "sessions_spawn", "image_generate", "skill_workshop"];

// The skill-workshop plugin registers the Workshop section as its tool's prompt guidance.
let resetPlugins: (() => void) | undefined;
beforeAll(async () => {
  resetPlugins = (await activateWorkshopPluginForTest()).reset;
});
afterAll(() => resetPlugins?.());

function sectionBody(prompt: string, heading: string) {
  const start = prompt.indexOf(heading);
  expect(start, heading).toBeGreaterThanOrEqual(0);
  const end = prompt.indexOf("\n## ", start + heading.length);
  return prompt.slice(start, end < 0 ? undefined : end).trim();
}

describe("buildAgentHarnessBasePrompt", () => {
  it("renders the regular prompt's policy sections byte for byte, without turn facts", () => {
    const regular = buildAgentSystemPrompt({ workspaceDir: "/work", toolNames });
    const base = buildAgentHarnessBasePrompt({ toolNames });

    for (const heading of [
      "## Execution Bias",
      "## Promised Work",
      "## Tool Call Style",
      "## Care",
      "## OpenClaw Control",
      "## Skill Workshop",
    ]) {
      expect(sectionBody(base, heading)).toBe(sectionBody(regular, heading));
    }
    // These change between turns and would invalidate the pinned bytes.
    for (const turnFact of ["## Workspace", "## Runtime\n", "## Skills", "Runtime: agent="]) {
      expect(base).not.toContain(turnFact);
    }
  });

  it("renders provider policy and gates capability guidance on the tool set", () => {
    const withTools = buildAgentHarnessBasePrompt({
      toolNames,
      promptContribution: {
        dynamicSuffix: "turn-only suffix",
        sectionOverrides: { interaction_style: "## Interaction Style\nProvider voice." },
      },
    });
    expect(withTools).toContain("Provider voice.");
    expect(withTools).toContain("`image_generate`");
    expect(withTools).not.toContain("turn-only suffix");

    expect(buildAgentHarnessBasePrompt({ toolNames: [] })).not.toContain("image_generate");
    // Minimal and none prompt modes stay lean.
    const minimal = buildAgentHarnessBasePrompt({ toolNames, promptMode: "minimal" });
    expect(minimal).not.toContain("## Execution Bias");
    expect(minimal).not.toContain("## Documentation");
    expect(sectionBody(minimal, "## Promised Work")).toBe(
      sectionBody(withTools, "## Promised Work"),
    );

    expect(buildAgentHarnessBasePrompt({ toolNames, promptMode: "none" })).toBe(
      "You are a personal assistant running inside OpenClaw.",
    );
  });

  // Same gate as the regular prompt: config enables the section, the tools pick tool or bracket form.
  it.each([
    ["full", true, ["continue_work", "continue_delegate", "request_compaction", "sessions_yield"]],
    ["minimal", true, ["continue_work", "continue_delegate", "request_compaction"]],
    ["full", true, []],
    ["full", false, []],
  ] as const)(
    "carries the regular continuation guidance (%s, enabled: %s, %j)",
    (mode, on, cont) => {
      const config = { agents: { defaults: { continuation: { enabled: on } } } };
      const names = [...toolNames, ...cont];
      const regular = buildAgentSystemPrompt({
        workspaceDir: "/work",
        toolNames: names,
        promptMode: mode,
        continuationEnabled: on,
      });
      const base = buildAgentHarnessBasePrompt({ config, toolNames: names, promptMode: mode });
      // Plugin harness builders that assemble their own sections take the same guide.
      const plugin = buildContinuationGuidancePrompt({
        config,
        toolNames: names,
        promptMode: mode,
      });
      const heading = mode === "full" ? "## Continuation & Delegation" : "## Chain Delegation";
      // The regular prompt drops blank lines; the guidance lines themselves are shared.
      const lines = (prompt = "") =>
        prompt.includes(heading) ? sectionBody(prompt, heading).split("\n").filter(Boolean) : [];
      expect(lines(base)).toEqual(lines(regular));
      expect(lines(plugin)).toEqual(lines(regular));
      expect(lines(base).length > 0).toBe(on);
      for (const hint of delegateToolHint(new Set(cont))) {
        expect(base).toContain(hint);
        expect(plugin).toContain(hint);
      }
      const none = buildContinuationGuidancePrompt({
        config,
        toolNames: names,
        promptMode: "none",
      });
      expect(none).toBeUndefined();
    },
  );
});
