import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { shouldHandleTextCommands } from "../auto-reply/commands-text-routing.js";
import { isRestartEnabled } from "../config/commands.flags.js";
import { resolveNativeCommandsEnabled } from "../config/commands.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { classifyAgentToolSource } from "../plugins/tool-metadata.js";
import { describeSystemAgentConfigConflict } from "../system-agent/setup-config-snapshot.js";
import type { PreparedTtsPreferences } from "../tts/tts-preferences.js";
import { buildTtsSystemPromptHintAsync } from "../tts/tts-settings.js";
import { isAgentToolExecutionAvailable } from "./agent-tool-availability.js";
import { resolveMainSessionDelegationMode } from "./delegation-guidance.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
<<<<<<< ours
import { buildAgentSystemPrompt, buildAgentSystemPromptParts } from "./system-prompt.js";
||||||| base
import { buildAgentSystemPrompt } from "./system-prompt.js";
=======
import {
  beginSovereignPromptRender,
  resolveSovereignPromptSnapshot,
  type SovereignPromptSpans,
} from "./sovereign-prompts/runtime.js";
import { buildAgentSystemPrompt } from "./system-prompt.js";
>>>>>>> theirs
import { resolveEffectiveToolFsWorkspaceOnly } from "./tool-fs-policy.js";

type ConfiguredAgentSystemPromptParams = Omit<
  Parameters<typeof buildAgentSystemPrompt>[0],
  "sovereign"
> & {
  config?: OpenClawConfig;
  agentId?: string;
  prepareSessionProjectGuidance?: () => Promise<string | undefined>;
  preparedTtsPreferences?: PreparedTtsPreferences;
  tools?: { name: string; parameters: unknown }[];
  preparedModelRuntime?: Pick<PreparedModelRuntimeSnapshot, "configuredModelAliases">;
  /** The sovereign spans this render placed, for transform and provider request checks. */
  onRenderedSovereignSpans?: (spans: SovereignPromptSpans) => void;
};

function buildModelAliasLines(owner: ConfiguredAgentSystemPromptParams["preparedModelRuntime"]) {
  if (!owner) {
    return [];
  }
  return (owner.configuredModelAliases ?? [])
    .toSorted((a, b) => a.alias.localeCompare(b.alias))
    .map(({ alias, provider, model }) => `- ${alias}: ${provider}/${model}`);
}

<<<<<<< ours
export function callableAgentToolNames(tools: readonly { name: string }[]): string[] {
  return tools.filter(isAgentToolExecutionAvailable).map((tool) => tool.name);
}

async function resolveConfiguredRenderParams(
  params: ConfiguredAgentSystemPromptParams,
): Promise<Parameters<typeof buildAgentSystemPrompt>[0]> {
||||||| base
/** Builds the agent system prompt after applying config-derived prompt fields. */
export async function buildConfiguredAgentSystemPrompt(params: ConfiguredAgentSystemPromptParams) {
=======
/**
 * Builds the agent system prompt after applying config-derived prompt fields.
 *
 * The only production path to the renderer, so it is the sovereign prompt chokepoint
 * (openclaw#1321, design § 4.6): a refused, unloaded or unresolvable `enforce` agent
 * throws a content-free `SovereignPromptRefusal` here, before anything renders, on every
 * caller (attempts, compaction, fork rebuilds, CLI backends, `/context`).
 */
export async function buildConfiguredAgentSystemPrompt(params: ConfiguredAgentSystemPromptParams) {
>>>>>>> theirs
  const {
    config,
    tools,
    agentId: explicitAgentId,
    preparedModelRuntime,
    preparedTtsPreferences,
    prepareSessionProjectGuidance,
    onRenderedSovereignSpans,
    ...renderParams
  } = params;
  const agentId = explicitAgentId ?? (tools ? params.runtimeInfo?.agentId : undefined);
  const snapshot = resolveSovereignPromptSnapshot({
    config,
    agentId: explicitAgentId ?? params.runtimeInfo?.agentId,
  });
  const sovereign = snapshot ? beginSovereignPromptRender(snapshot) : undefined;
  const render = (input: Omit<Parameters<typeof buildAgentSystemPrompt>[0], "sovereign">) => {
    const prompt = buildAgentSystemPrompt({ ...input, sovereign });
    if (sovereign) {
      onRenderedSovereignSpans?.({
        agentId: sovereign.agentId,
        setDigest: sovereign.setDigest,
        instances: sovereign.instances,
      });
    }
    return prompt;
  };
  if (tools) {
    const callableTools = tools.filter(isAgentToolExecutionAvailable);
    renderParams.toolNames = callableTools.map((tool) => tool.name);
    renderParams.messageTool = callableTools.find(
      (tool) => tool.name.trim().toLowerCase() === "message",
    );
    const byServer = new Map<string, string>();
    for (const tool of callableTools) {
      const mcp = classifyAgentToolSource(tool).mcp;
      const server = mcp?.serverName?.trim();
      const instructions = mcp?.instructions?.trim();
      if (!server || !instructions || byServer.has(server)) {
        continue;
      }
      byServer.set(server, instructions);
    }
    renderParams.mcpServerInstructions = [...byServer].map(([server, instructions]) => ({
      server,
      instructions,
    }));
  }
  if (!config) {
<<<<<<< ours
    return renderParams;
||||||| base
    return buildAgentSystemPrompt(renderParams);
=======
    return render(renderParams);
>>>>>>> theirs
  }
  const channel = normalizeOptionalLowercaseString(renderParams.runtimeInfo?.channel) ?? "";
  const includeFullSections =
    renderParams.promptMode !== "minimal" && renderParams.promptMode !== "none";
  if (
    renderParams.toolNames?.includes("session_project") ||
    renderParams.capabilityToolNames?.includes("session_project")
  ) {
    renderParams.sessionProjectGuidance = await prepareSessionProjectGuidance?.();
  }
<<<<<<< ours
  return {
||||||| base
  return buildAgentSystemPrompt({
=======
  return render({
>>>>>>> theirs
    ...renderParams,
    openClawSetupIssue: describeSystemAgentConfigConflict(config),
    restartCommandsEnabled: isRestartEnabled(config),
    reasoningCommandsEnabled:
      shouldHandleTextCommands({ cfg: config, surface: channel }) ||
      resolveNativeCommandsEnabled({
        providerId: channel,
        providerSetting: config.channels?.[channel]?.commands?.native,
        globalSetting: config.commands?.native,
        config,
      }),
    ownerDisplay: "raw",
    ownerDisplaySecret: undefined,
    subagentDelegationMode: resolveMainSessionDelegationMode({
      config,
      agentId,
      sessionKey: renderParams.runtimeInfo?.sessionKey,
    }),
    ttsHint: includeFullSections
      ? await buildTtsSystemPromptHintAsync(config, agentId, {
          preparedTtsPreferences,
          messageToolOnly: renderParams.sourceReplyDeliveryMode === "message_tool_only",
        })
      : undefined,
    modelAliasLines: includeFullSections ? buildModelAliasLines(preparedModelRuntime) : [],
    memoryCitationsMode: config.memory?.citations,
    fsWorkspaceOnly: resolveEffectiveToolFsWorkspaceOnly({ cfg: config, agentId }),
  };
}

export async function buildConfiguredAgentSystemPrompt(params: ConfiguredAgentSystemPromptParams) {
  return buildAgentSystemPrompt(await resolveConfiguredRenderParams(params));
}

export async function buildConfiguredAgentSystemPromptParts(
  params: ConfiguredAgentSystemPromptParams,
) {
  return buildAgentSystemPromptParts(await resolveConfiguredRenderParams(params));
}
