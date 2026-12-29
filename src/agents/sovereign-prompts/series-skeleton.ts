import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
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
const QUOTED = `${SOVEREIGN_REDACTION_MARKER_PREFIX}\\q`;

type SeriesText = { prefix: string; renderedPrefix: string; hash: string };

function hasMarker(text: string): boolean {
  return text.includes(SOVEREIGN_REDACTION_MARKER_PREFIX);
}

function hasOnlyWholeMarkers(text: string): boolean {
  return !hasMarker(text.replace(MARKER, "").replaceAll(QUOTED, ""));
}

const markersIn = (...texts: string[]) => [
  ...new Set(texts.flatMap((text) => text.match(MARKER) ?? [])),
];

const digestOf = (prefix: string, renderedPrefix: string, markers: string[]) =>
  sha256Hex(JSON.stringify([prefix, renderedPrefix, markers]));

const quoteMarkers = (text: string) => text.replaceAll(SOVEREIGN_REDACTION_MARKER_PREFIX, QUOTED);

export function createSovereignSeries(params: {
  snapshot: Pick<SovereignPromptSnapshot, "agentId" | "generation" | "setDigest">;
  readSpans: () => SovereignPromptSpans | undefined;
}) {
  const { agentId, generation, setDigest } = params.snapshot;
  const refuse = (code: "marker_outside_span" | "series_invalid"): never => {
    throw new SovereignPromptRefusal(code, { generation });
  };
  const views = new WeakMap<SessionEntry, { entry: SessionEntry; stale: boolean } | "as-is">();

  const renderedMarkers = new Set<string>();

  const readInstances = () => {
    const instances = new Map<string, string>();
    const spans = params.readSpans() ?? refuse("marker_outside_span");
    for (const text of spans.instances.filter(Boolean)) {
      const marker = sovereignInstanceMarker(text) ?? refuse("marker_outside_span");
      instances.set(marker, text);
      renderedMarkers.add(marker);
    }
    return instances;
  };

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
    const { prefix, renderedPrefix, markers, digest } = saved;
    if (
      typeof prefix !== "string" ||
      typeof renderedPrefix !== "string" ||
      !isStringArray(markers) ||
      typeof digest !== "string"
    ) {
      return refuse("series_invalid");
    }
    if (digest !== digestOf(prefix, renderedPrefix, markers)) {
      log.warn(
        `[SOVEREIGN_SERIES_DISCARDED] agent=${agentId} generation=${generation} reason=checksum`,
      );
      return "stale";
    }
    if (
      !hasOnlyWholeMarkers(prefix) ||
      !hasOnlyWholeMarkers(renderedPrefix) ||
      markersIn(prefix, renderedPrefix).some((marker) => !markers.includes(marker))
    ) {
      return refuse("series_invalid");
    }
    return { prefix, renderedPrefix, hash: sha256Hex(prefix) };
  };

  return {
    hasMarker: (content: unknown): boolean =>
      content !== undefined && (typeof content !== "string" || hasMarker(content)),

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
          return refuse("marker_outside_span");
        }
      }
      skeleton += quoteMarkers(prompt.slice(covered));
      return tryFill(skeleton) === prompt ? skeleton : refuse("marker_outside_span");
    },

    fill: (skeleton: string): string => tryFill(skeleton) ?? refuse("series_invalid"),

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

    canFill: (skeleton: string): boolean => tryFill(skeleton) !== undefined,

    toSaved(data: unknown): unknown {
      if (!isRecord(data) || typeof data.prefix !== "string") {
        return data;
      }
      const { prefix, renderedPrefix, hash: _hash, ...rest } = data;
      const instances = [...readInstances().values()];
      if (
        typeof renderedPrefix !== "string" ||
        instances.some((text) => prefix.includes(text) || renderedPrefix.includes(text))
      ) {
        return refuse("marker_outside_span");
      }
      const markers = markersIn(prefix, renderedPrefix);
      if (markers.some((marker) => !renderedMarkers.has(marker))) {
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
          markers,
          digest: digestOf(prefix, renderedPrefix, markers),
        },
      };
    },
  };
}
