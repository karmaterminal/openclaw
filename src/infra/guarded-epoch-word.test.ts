import { describe, expect, it } from "vitest";
import {
  GUARDED_EPOCH_EXHAUSTED,
  GUARDED_EPOCH_MAX,
  GUARDED_WRITER_DEPTH_MAX,
  GuardedWriterDepthError,
  advanceGuardedEpochFrom,
  bumpGuardedEpoch,
  enterGuardedWriter,
  leaveGuardedWriter,
  readGuardedEpoch,
} from "./guarded-epoch-word.js";

function word(initial = 0) {
  const cell = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2));
  Atomics.store(cell, 1, initial);
  return cell;
}

describe("guarded epoch word", () => {
  it("saturates at the exhausted sentinel and never repeats a published epoch", () => {
    const cell = word();
    const published = new Set<number>();
    expect(advanceGuardedEpochFrom(cell, 1, 0)).toBe(true);
    published.add(readGuardedEpoch(cell, 1));
    Atomics.store(cell, 1, GUARDED_EPOCH_MAX - 1);
    const observed: number[] = [];
    let previous = readGuardedEpoch(cell, 1);
    for (let step = 0; step < 4; step++) {
      const current = readGuardedEpoch(cell, 1);
      if (advanceGuardedEpochFrom(cell, 1, current)) {
        published.add(readGuardedEpoch(cell, 1));
      }
      bumpGuardedEpoch(cell, 1);
      const next = readGuardedEpoch(cell, 1);
      observed.push(next);
      expect(next).toBeGreaterThanOrEqual(previous);
      previous = next;
    }
    expect(observed.at(-1)).toBe(GUARDED_EPOCH_EXHAUSTED);
    expect(observed.filter((value) => value === GUARDED_EPOCH_EXHAUSTED).length).toBeGreaterThan(1);
    expect(published.has(GUARDED_EPOCH_EXHAUSTED)).toBe(false);
    for (const value of observed.slice(observed.indexOf(GUARDED_EPOCH_EXHAUSTED))) {
      expect(published.has(value)).toBe(false);
    }
    expect(bumpGuardedEpoch(cell, 1)).toBe(GUARDED_EPOCH_EXHAUSTED);
    expect(readGuardedEpoch(cell, 1)).toBe(GUARDED_EPOCH_EXHAUSTED);
    expect(advanceGuardedEpochFrom(cell, 1, GUARDED_EPOCH_EXHAUSTED)).toBe(false);
    expect(advanceGuardedEpochFrom(cell, 1, GUARDED_EPOCH_MAX)).toBe(false);
  });

  it("publishes only from the expected epoch", () => {
    const cell = word(7);
    expect(advanceGuardedEpochFrom(cell, 1, 6)).toBe(false);
    expect(readGuardedEpoch(cell, 1)).toBe(7);
    expect(advanceGuardedEpochFrom(cell, 1, 7)).toBe(true);
    expect(readGuardedEpoch(cell, 1)).toBe(8);
    expect(bumpGuardedEpoch(cell, 1)).toBe(8);
    expect(readGuardedEpoch(cell, 1)).toBe(9);
  });

  it("bounds writer depth and never goes below zero", () => {
    const cell = word(GUARDED_WRITER_DEPTH_MAX - 1);
    enterGuardedWriter(cell, 1);
    expect(() => enterGuardedWriter(cell, 1)).toThrow(GuardedWriterDepthError);
    expect(readGuardedEpoch(cell, 1)).toBe(GUARDED_WRITER_DEPTH_MAX);
    const empty = word();
    leaveGuardedWriter(empty, 1);
    expect(readGuardedEpoch(empty, 1)).toBe(0);
  });
});
