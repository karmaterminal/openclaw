/**
 * Final assembly of the configured agent prompt: nested section lines joined, the stable
 * region's LRU, and the last blinding pass. Split from system-prompt.ts, which renders the
 * sections (max-lines).
 */
import { pruneMapToMaxSize } from "../infra/map-size.js";
import type { SovereignPromptRender } from "./sovereign-prompts/runtime.js";
import { blindWorkspace } from "./system-prompt-runtime.js";

export type PromptLine = string | false | undefined | PromptLine[];

export function joinPromptLines(lines: readonly PromptLine[]): string {
  return lines
    .map((line) => (Array.isArray(line) ? joinPromptLines(line) : line))
    .filter(Boolean)
    .join("\n");
}

const SYSTEM_PROMPT_STABLE_PREFIX_CACHE_LIMIT = 64;

const stablePromptPrefixCache = new Map<string, string>();

export function cacheStablePromptPrefix(key: string, build: () => string): string {
  const cached = stablePromptPrefixCache.get(key);
  if (cached !== undefined) {
    stablePromptPrefixCache.delete(key);
    stablePromptPrefixCache.set(key, cached);
    return cached;
  }

  const value = build();
  stablePromptPrefixCache.set(key, value);
  pruneMapToMaxSize(stablePromptPrefixCache, SYSTEM_PROMPT_STABLE_PREFIX_CACHE_LIMIT);
  return value;
}

/** Blinds workspace paths and re-registers sovereign instances as they then ship. */
export function blindSovereignPrompt(
  prompt: string,
  params: Parameters<typeof blindWorkspace>[1] & { sovereign?: SovereignPromptRender },
): string {
  if (params.runtimeInfo?.blind) {
    params.sovereign?.rewrite((text) => blindWorkspace(text, params));
  }
  return blindWorkspace(prompt, params);
}
