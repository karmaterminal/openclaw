/**
 * The saved prompt series of a sovereign agent on the built-in runtime (openclaw#1732).
 *
 * The series pins one system prompt per session and saves it in the transcript. For an
 * `enforce` agent every rendered sovereign instance is saved as its one-line marker
 * instead, and the text is put back in memory only, from the generation this process
 * loaded. A saved copy names that generation, so a copy of another one is rebuilt.
 */
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  sovereignInstanceMarker,
  SOVEREIGN_REDACTION_MARKER_PREFIX,
} from "../../logging/sovereign-redaction.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { SessionEntry } from "../sessions/session-manager-types.js";
import type { SovereignPromptSpans } from "./runtime.js";
import { SovereignPromptRefusal, type SovereignPromptSnapshot } from "./snapshot.js";

const log = createSubsystemLogger("agents/sovereign-prompts");
const SERIES_ENTRY = "openclaw.system-prompt";
const MARKER = /<!-- openclaw:sovereign [a-z0-9/-]+ sha256:[0-9a-f]{12} bytes:\d+ -->/g;
/**
 * How a marker that is only quoted is saved, in a workspace note about this feature for
 * example. It is never filled, and a note can't stop its agent's runs.
 */
const QUOTED = `${SOVEREIGN_REDACTION_MARKER_PREFIX}\\q`;

type SeriesText = { prefix: string; renderedPrefix: string; hash: string };

export type SovereignSeries = ReturnType<typeof createSovereignSeries>;

/** Whether a skeleton text holds a marker, placed or quoted. */
function hasMarker(text: string): boolean {
  return text.includes(SOVEREIGN_REDACTION_MARKER_PREFIX);
}

/** Whether every marker in a saved text is a whole placed marker or a quoted one. */
function hasOnlyWholeMarkers(text: string): boolean {
  return !hasMarker(text.replace(MARKER, "").replaceAll(QUOTED, ""));
}

/** Covers both saved texts; the stock series' own hash covers the pinned one only. */
const digestOf = (prefix: string, renderedPrefix: string) =>
  sha256Hex(JSON.stringify([prefix, renderedPrefix]));

const quoteMarkers = (text: string) => text.replaceAll(SOVEREIGN_REDACTION_MARKER_PREFIX, QUOTED);

export function createSovereignSeries(params: {
  snapshot: Pick<SovereignPromptSnapshot, "agentId" | "generation" | "setDigest">;
  /** The applied render's spans; a tool refresh can render again mid-run. */
  readSpans: () => SovereignPromptSpans | undefined;
}) {
  const { agentId, generation, setDigest } = params.snapshot;
  const refuse = (code: "marker_outside_span" | "series_invalid"): never => {
    throw new SovereignPromptRefusal(code, { generation });
  };
  // One attempt reads the same saved copy many times.
  const views = new WeakMap<SessionEntry, { entry: SessionEntry; stale: boolean } | "as-is">();

  const readInstances = () => {
    const instances = new Map<string, string>();
    const spans = params.readSpans() ?? refuse("marker_outside_span");
    for (const text of spans.instances.filter(Boolean)) {
      instances.set(sovereignInstanceMarker(text) ?? refuse("marker_outside_span"), text);
    }
    return instances;
  };

  /** Undefined when a marker names no instance of the applied render. */
  const tryFill = (skeleton: string): string | undefined => {
    const instances = readInstances();
    let filled = "";
    let at = 0;
    const unquote = (text: string) => text.replaceAll(QUOTED, SOVEREIGN_REDACTION_MARKER_PREFIX);
    for (const match of skeleton.matchAll(MARKER)) {
      const text = instances.get(match[0]);
      if (text === undefined) {
        return undefined;
      }
      filled += unquote(skeleton.slice(at, match.index)) + text;
      at = match.index + match[0].length;
    }
    return filled + unquote(skeleton.slice(at));
  };

  const readSavedText = (data: Record<string, unknown>): SeriesText | "stale" | undefined => {
    if (!Object.hasOwn(data, "sovereign")) {
      // Text saved before this agent had its own prompt; a restart marker carries none.
      return typeof data.prefix === "string" ? "stale" : undefined;
    }
    const saved = data.sovereign;
    if (
      !isRecord(saved) ||
      typeof saved.agentId !== "string" ||
      typeof saved.generation !== "string" ||
      typeof saved.setDigest !== "string"
    ) {
      return refuse("series_invalid");
    }
    if (
      saved.agentId !== agentId ||
      saved.generation !== generation ||
      saved.setDigest !== setDigest
    ) {
      return "stale";
    }
    const { prefix, renderedPrefix, digest } = saved;
    if (
      typeof prefix !== "string" ||
      typeof renderedPrefix !== "string" ||
      typeof digest !== "string"
    ) {
      return refuse("series_invalid");
    }
    if (digest !== digestOf(prefix, renderedPrefix)) {
      // The row changed after it was saved. None of it is used: the loaded text is the authority.
      log.warn(
        `[SOVEREIGN_SERIES_DISCARDED] agent=${agentId} generation=${generation} reason=checksum`,
      );
      return "stale";
    }
    if (!hasOnlyWholeMarkers(prefix) || !hasOnlyWholeMarkers(renderedPrefix)) {
      return refuse("series_invalid");
    }
    return { prefix, renderedPrefix, hash: sha256Hex(prefix) };
  };

  return {
    /** Whether text for the history holds a marker; anything but plain text counts as one. */
    hasMarker: (content: unknown): boolean =>
      content !== undefined && (typeof content !== "string" || hasMarker(content)),

    /** The prompt with each instance as its marker; refused unless it fills back exactly. */
    skeletonOf(prompt: string): string {
      const found: { start: number; end: number; marker: string }[] = [];
      for (const [marker, text] of readInstances()) {
        for (let at = prompt.indexOf(text); at !== -1; at = prompt.indexOf(text, at + 1)) {
          found.push({ start: at, end: at + text.length, marker });
        }
      }
      let skeleton = "";
      let covered = 0;
      for (const { start, end, marker } of found.toSorted(
        (a, b) => a.start - b.start || b.end - a.end,
      )) {
        if (start >= covered) {
          skeleton += quoteMarkers(prompt.slice(covered, start)) + marker;
          covered = end;
        } else if (end > covered) {
          // Two instances share characters, so replacing one would leave part of the other.
          return refuse("marker_outside_span");
        }
      }
      skeleton += quoteMarkers(prompt.slice(covered));
      return tryFill(skeleton) === prompt ? skeleton : refuse("marker_outside_span");
    },

    fill: (skeleton: string): string => tryFill(skeleton) ?? refuse("series_invalid"),

    /**
     * The entries with the newest saved series as the series owner reads it. A copy of another
     * generation or agent, one whose checksum fails, or one with stock text shows no text, so
     * the series restarts.
     */
    view(entries: SessionEntry[]): { entries: SessionEntry[]; stale: boolean } {
      const index = entries.findLastIndex(
        (entry) => entry.type === "custom" && entry.customType === SERIES_ENTRY,
      );
      const entry = entries[index];
      if (entry?.type !== "custom" || !isRecord(entry.data)) {
        return { entries, stale: false };
      }
      let shown = views.get(entry);
      if (!shown) {
        const saved = readSavedText(entry.data);
        const { prefix: _p, renderedPrefix: _r, hash: _h, sovereign: _s, ...data } = entry.data;
        const stale = saved === "stale";
        shown = saved
          ? { entry: { ...entry, data: stale ? data : { ...data, ...saved } }, stale }
          : "as-is";
        views.set(entry, shown);
      }
      return shown === "as-is"
        ? { entries, stale: false }
        : { entries: entries.with(index, shown.entry), stale: shown.stale };
    },

    /** False when the applied render no longer has an instance the saved prompt names. */
    canFill: (skeleton: string): boolean => tryFill(skeleton) !== undefined,

    /** What the transcript keeps of one series row. */
    toSaved(data: unknown): unknown {
      if (!isRecord(data) || typeof data.prefix !== "string") {
        return data;
      }
      const { prefix, renderedPrefix, hash: _hash, ...rest } = data;
      // Last check before the write: no text of the applied render is left in the row.
      const instances = [...readInstances().values()];
      if (
        typeof renderedPrefix !== "string" ||
        instances.some((text) => prefix.includes(text) || renderedPrefix.includes(text))
      ) {
        return refuse("marker_outside_span");
      }
      return {
        ...rest,
        sovereign: {
          agentId,
          generation,
          setDigest,
          prefix,
          renderedPrefix,
          digest: digestOf(prefix, renderedPrefix),
        },
      };
    },
  };
}
