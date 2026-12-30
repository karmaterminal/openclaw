import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { afterEach, expect, it } from "vitest";
import {
  registerSovereignRenderedInstance,
  resetSovereignRedactionForTests,
  sovereignInstanceMarker,
} from "../../logging/sovereign-redaction.js";
import type { SessionEntry } from "../sessions/session-manager-types.js";
import { createSovereignSeries } from "./series-skeleton.js";

afterEach(resetSovereignRedactionForTests);

const snapshot = { agentId: "main", generation: "g1", setDigest: "a".repeat(64) };
const IDENTITY = "You are a synthetic fixture.\n## Own heading\nWith two paragraphs.";
const CARE = "Handle fixtures with care.";

function seriesOf(instances: Record<string, string>, over: Partial<typeof snapshot> = {}) {
  for (const [slot, text] of Object.entries(instances)) {
    registerSovereignRenderedInstance(text, slot);
  }
  const applied = { agentId: "main", setDigest: snapshot.setDigest, instances: [] as string[] };
  applied.instances = Object.values(instances);
  return createSovereignSeries({ snapshot: { ...snapshot, ...over }, readSpans: () => applied });
}
const series = (over: Partial<typeof snapshot> = {}) =>
  seriesOf({ "identity/opening": IDENTITY, "safety/care": CARE }, over);

const row = (data: unknown, id = "row"): SessionEntry => ({
  type: "custom",
  customType: "openclaw.system-prompt",
  data,
  id,
  parentId: null,
  timestamp: "2026-10-01T00:00:00Z",
});
const checkpoint = (prefix: string, renderedPrefix = prefix) => ({
  prefix,
  renderedPrefix,
  hash: sha256Hex(prefix),
  routeKey: "route",
  historyId: null,
  tools: [],
  restart: true,
});
const digestOf = (prefix: string, renderedPrefix: string, markers: string[]) =>
  sha256Hex(JSON.stringify([prefix, renderedPrefix, markers]));
const refusal = (code: string) => expect.objectContaining({ code });

it("replaces every copy of an instance and fills the prompt back byte for byte", () => {
  const prompt = `${IDENTITY}\n\n## Care\n${CARE}\n\n# Notes\nquoted: ${CARE}\n`;
  const skeleton = series().skeletonOf(prompt);
  expect(skeleton).not.toContain("fixture.");
  expect(skeleton).not.toContain("## Own heading");
  expect(skeleton).toBe(
    `${sovereignInstanceMarker(IDENTITY)}\n\n## Care\n${sovereignInstanceMarker(CARE)}\n\n# Notes\nquoted: ${sovereignInstanceMarker(CARE)}\n`,
  );
  expect(series().fill(skeleton)).toBe(prompt);
});

it.each([
  ["a marker of the applied render", () => sovereignInstanceMarker(CARE)!],
  ["a marker nothing here rendered", () => "<!-- openclaw:sovereign x/y sha256:0 bytes:1 -->"],
  ["the escape itself", () => "<!-- openclaw:sovereign\\q <!-- openclaw:sovereign\\q\\q"],
])("keeps a workspace note that quotes %s as the plain text it is", (_name, quote) => {
  const codec = series();
  const prompt = `${CARE}\n\n# MEMORY.md\nThe series saves ${quote()} for us.`;
  const skeleton = codec.skeletonOf(prompt);
  expect(codec.fill(skeleton)).toBe(prompt);
  // Also through a saved copy: the quote is neither filled nor taken for damage.
  const { entries } = codec.view([row(codec.toSaved(checkpoint(skeleton)))]);
  expect(entries[0]).toMatchObject({ data: { prefix: skeleton } });
});

it("prefers the longest instance and refuses two that share characters", () => {
  const nested = seriesOf({ "a/long": "alpha beta gamma", "a/short": "beta" });
  expect(nested.skeletonOf("alpha beta gamma, beta")).toBe(
    `${sovereignInstanceMarker("alpha beta gamma")}, ${sovereignInstanceMarker("beta")}`,
  );
  const overlapping = seriesOf({ "b/left": "one two", "b/right": "two three" });
  expect(() => overlapping.skeletonOf("one two three")).toThrow(refusal("marker_outside_span"));
});

it("refuses a prompt whose render left no spans to replace", () => {
  const codec = createSovereignSeries({ snapshot, readSpans: () => undefined });
  expect(() => codec.skeletonOf(`${CARE} and more`)).toThrow(refusal("marker_outside_span"));
});

it("saves markers under the loaded generation and never a prompt text", () => {
  const codec = series();
  const skeleton = codec.skeletonOf(`${IDENTITY}\n\n${CARE}`);
  const saved = codec.toSaved(checkpoint(skeleton));
  expect(saved).toEqual({
    routeKey: "route",
    historyId: null,
    tools: [],
    restart: true,
    sovereign: {
      ...snapshot,
      prefix: skeleton,
      renderedPrefix: skeleton,
      markers: [sovereignInstanceMarker(IDENTITY), sovereignInstanceMarker(CARE)],
      digest: digestOf(skeleton, skeleton, [
        sovereignInstanceMarker(IDENTITY)!,
        sovereignInstanceMarker(CARE)!,
      ]),
    },
  });
  const marker = { restart: true, routeKey: "route" };
  expect(codec.toSaved(marker)).toBe(marker);
  for (const leaking of [checkpoint(CARE), checkpoint(skeleton, `x ${IDENTITY}`)]) {
    expect(() => codec.toSaved(leaking)).toThrow(refusal("marker_outside_span"));
  }
  const unplaced = skeleton.replace(/sha256:[0-9a-f]{12}/, "sha256:000000000000");
  for (const wrong of [checkpoint(unplaced), checkpoint(skeleton, unplaced)]) {
    expect(() => codec.toSaved(wrong)).toThrow(refusal("marker_outside_span"));
  }
});

it("lists what each render placed when the pinned and the latest prompt differ", () => {
  const applied = { agentId: "main", setDigest: snapshot.setDigest, instances: [IDENTITY] };
  registerSovereignRenderedInstance(IDENTITY, "identity/opening");
  registerSovereignRenderedInstance(CARE, "safety/care");
  const codec = createSovereignSeries({ snapshot, readSpans: () => applied });
  const pinned = codec.skeletonOf(IDENTITY);
  applied.instances = [CARE];
  const latest = codec.skeletonOf(CARE);
  const saved = codec.toSaved(checkpoint(pinned, latest));
  expect(saved).toMatchObject({ sovereign: { markers: [pinned, latest] } });
  const next = createSovereignSeries({ snapshot, readSpans: () => applied });
  expect(next.view([row(saved)])).toEqual({
    entries: [row(checkpoint(pinned, latest))],
    stale: false,
  });
  expect(next.canFill(pinned)).toBe(false);
});

it("reads back its own copy, and shows no text of another generation, agent or a stock prompt", () => {
  const codec = series();
  const skeleton = codec.skeletonOf(CARE);
  const own = row(codec.toSaved(checkpoint(skeleton)));
  const shown = codec.view([row({ note: 1 }, "old"), own]);
  expect(shown.stale).toBe(false);
  expect(shown.entries[1]).toEqual(row(checkpoint(skeleton)));
  expect(codec.view([own]).entries[0]).toBe(shown.entries[1]);

  const others = [
    series({ generation: "g0" }).toSaved(checkpoint(skeleton)),
    series({ agentId: "other" }).toSaved(checkpoint(skeleton)),
    series({ setDigest: "b".repeat(64) }).toSaved(checkpoint(skeleton)),
    checkpoint("Stock prompt."),
  ];
  for (const data of others) {
    const view = codec.view([row(data)]);
    expect(view.stale).toBe(true);
    expect(view.entries[0]).toEqual(
      row({ routeKey: "route", historyId: null, tools: [], restart: true }),
    );
  }
  const marker = [row({ restart: true, routeKey: "route" })];
  expect(codec.view(marker)).toEqual({ entries: marker, stale: false });
});

it("discards a copy that changed after it was saved, even one with a damaged marker", () => {
  const codec = series();
  const skeleton = codec.skeletonOf(CARE);
  const markers = [sovereignInstanceMarker(CARE)!];
  const good = { ...snapshot, prefix: skeleton, renderedPrefix: skeleton, markers };
  const digest = digestOf(skeleton, skeleton, markers);
  for (const sovereign of [
    { ...good, prefix: `${skeleton} edited`, digest },
    { ...good, markers: [...markers, "<!-- another -->"], digest },
    { ...good, renderedPrefix: `${skeleton} edited`, digest },
    { ...good, prefix: skeleton.slice(0, -4), digest },
  ]) {
    const view = codec.view([row({ routeKey: "route", sovereign })]);
    expect(view).toEqual({ entries: [row({ routeKey: "route" })], stale: true });
  }
});

it("refuses a copy of the loaded generation that was saved wrong", () => {
  const codec = series();
  const skeleton = codec.skeletonOf(CARE);
  const markers = [sovereignInstanceMarker(CARE)!];
  const good = { ...snapshot, prefix: skeleton, renderedPrefix: skeleton, markers };
  const cut = skeleton.slice(0, -4);
  const unplaced = skeleton.replace(/sha256:[0-9a-f]{12}/, "sha256:000000000000");
  for (const sovereign of [
    { ...good, prefix: cut, digest: digestOf(cut, skeleton, markers) },
    { ...good, renderedPrefix: cut, digest: digestOf(skeleton, cut, markers) },
    { ...good, prefix: unplaced, digest: digestOf(unplaced, skeleton, markers) },
    { ...good, renderedPrefix: unplaced, digest: digestOf(skeleton, unplaced, markers) },
    { ...good, markers: undefined, digest: digestOf(skeleton, skeleton, markers) },
    { ...good, digest: undefined },
    { ...good, setDigest: undefined, digest: digestOf(skeleton, skeleton, markers) },
    null,
  ]) {
    expect(() => codec.view([row({ routeKey: "route", sovereign })])).toThrow(
      refusal("series_invalid"),
    );
  }
});

it("can't fill a marker whose instance the applied render dropped", () => {
  const before = series();
  const skeleton = before.skeletonOf(`${IDENTITY}\n${CARE}`);
  const without = seriesOf({ "identity/opening": IDENTITY });
  expect(without.view([row(before.toSaved(checkpoint(skeleton)))])).toMatchObject({
    entries: [{ data: { prefix: skeleton } }],
    stale: false,
  });
  expect(without.canFill(skeleton)).toBe(false);
  expect(() => without.fill(skeleton)).toThrow(refusal("series_invalid"));
  expect(series().canFill(skeleton)).toBe(true);
});
