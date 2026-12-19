export const GUARDED_EPOCH_MAX = 0x7fff_fffe;
export const GUARDED_EPOCH_EXHAUSTED = 0x7fff_ffff;
export const GUARDED_WRITER_DEPTH_MAX = 1 << 20;

export class GuardedWriterDepthError extends Error {
  readonly reason = "writer_depth_exceeded";

  constructor() {
    super("Guarded writer depth exceeded");
    this.name = "GuardedWriterDepthError";
  }
}

export function readGuardedEpoch(word: Int32Array<SharedArrayBuffer>, index: number): number {
  return Atomics.load(word, index);
}

export function nextGuardedEpoch(epoch: number): number {
  return epoch >= GUARDED_EPOCH_MAX ? GUARDED_EPOCH_EXHAUSTED : epoch + 1;
}

export function bumpGuardedEpoch(word: Int32Array<SharedArrayBuffer>, index: number): number {
  for (;;) {
    const previous = Atomics.load(word, index);
    if (previous === GUARDED_EPOCH_EXHAUSTED) {
      return previous;
    }
    if (Atomics.compareExchange(word, index, previous, nextGuardedEpoch(previous)) === previous) {
      return previous;
    }
  }
}

export function advanceGuardedEpochFrom(
  word: Int32Array<SharedArrayBuffer>,
  index: number,
  expected: number,
): boolean {
  if (expected < 0 || expected >= GUARDED_EPOCH_MAX) {
    return false;
  }
  return Atomics.compareExchange(word, index, expected, expected + 1) === expected;
}

export function enterGuardedWriter(cell: Int32Array<SharedArrayBuffer>, index: number): void {
  for (;;) {
    const depth = Atomics.load(cell, index);
    if (depth >= GUARDED_WRITER_DEPTH_MAX) {
      throw new GuardedWriterDepthError();
    }
    if (Atomics.compareExchange(cell, index, depth, depth + 1) === depth) {
      return;
    }
  }
}

export function leaveGuardedWriter(cell: Int32Array<SharedArrayBuffer>, index: number): void {
  for (;;) {
    const depth = Atomics.load(cell, index);
    if (depth <= 0) {
      return;
    }
    if (Atomics.compareExchange(cell, index, depth, depth - 1) === depth) {
      return;
    }
  }
}
