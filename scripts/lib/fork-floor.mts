import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { RatchetForkFloor } from "./shrink-ratchet.mts";

// Fork-only (karmaterminal/openclaw). The cont-v8 fork-debt floor for a per-file count ratchet,
// per 🌊's rulings (room msg 1577029001426370711, 2026-11-30): a path's allowance is upstream's
// allowance plus its historical fork increment, count@floor - count@merge-base, both immutable.
// Upstream's allowlist and ratchet run unchanged; only an explicit --fork-floor reads this.
//
// Every run re-derives the file before admitting anything:
// - each increment <= count@floor - count@merge-base, counted by the ratchet's own counter;
// - each recorded count equals the recount, and a fork-path row is absent at the merge-base;
// - a fork-pins row (upstream's path) reconciles with its per-pin provenance sidecar;
// - no entry grew, and no path or floor commit changed, since the previous committed version.
// Every check reads exact objects, so a shallow clone cannot make one pass wrongly. A missing
// object fails closed, never skips: Mode-B's static checkout has full commit history.

type FloorRow = {
  increment: number;
  mergeBaseCount: number | null;
  floorCount: number;
  basis: "fork-path" | "fork-pins";
};
type FloorFile = {
  floor: string;
  mergeBase: string;
  provenance?: string;
  rows: Map<string, FloorRow>;
};
type ForkFloorCounters = {
  // The ratchet's own per-file counter at a ref; throws when it cannot read the file.
  countAtRef: (ref: string, filePath: string) => number;
  // The ratchet's own per-line counter, for the provenance sidecar.
  countLine: (line: string) => number;
};

const COMMIT = /^[0-9a-f]{40}$/u;
const PIN_CLASSES = new Set(["upstream", "fork", "fork-copy"]);

function git(root: string, args: string[]) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function requireCommit(root: string, label: string, ref: string, what: string) {
  try {
    execFileSync("git", ["cat-file", "-e", ref + "^{commit}"], {
      cwd: root,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
      stdio: "ignore",
    });
  } catch {
    throw new Error(
      `${label}: ${what} ${ref} is not in this clone (shallow or partial history), so the fork ` +
        "floor cannot be verified. Failing closed; fetch full commit history.",
    );
  }
}

function isAncestor(root: string, ancestor: string, descendant: string) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
      cwd: root,
      stdio: "ignore",
    });
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 1) {
      return false;
    }
    throw error;
  }
}

function existsAt(root: string, ref: string, filePath: string) {
  return git(root, ["ls-tree", "--name-only", ref, "--", filePath]).trim() === filePath;
}

function readChecked(root: string, filePath: string, staged: boolean) {
  return staged
    ? git(root, ["show", ":" + filePath])
    : fs.readFileSync(path.join(root, filePath), "utf8");
}

function dataLines(source: string) {
  return source.split(/\r?\n/u).filter((line) => line !== "" && !line.startsWith("#"));
}

function parseHeader(source: string, label: string) {
  const header = new Map<string, string>();
  for (const line of source.split(/\r?\n/u)) {
    const meta = /^# (floor|merge-base|provenance): (\S+)$/u.exec(line);
    if (meta?.[1] && meta[2]) {
      if (header.has(meta[1])) {
        throw new Error(`${label}: duplicate "${meta[1]}" header`);
      }
      header.set(meta[1], meta[2]);
    }
  }
  const floor = header.get("floor") ?? "";
  const mergeBase = header.get("merge-base") ?? "";
  if (!COMMIT.test(floor) || !COMMIT.test(mergeBase)) {
    throw new Error(
      `${label}: needs "# floor: <sha>" and "# merge-base: <sha>" headers (full SHAs)`,
    );
  }
  return { floor, mergeBase, provenance: header.get("provenance") };
}

const count = (field: string | undefined) =>
  field !== undefined && /^\d+$/u.test(field) ? Number(field) : undefined;

function parseForkFloor(source: string, label: string): FloorFile {
  const rows = new Map<string, FloorRow>();
  for (const line of dataLines(source)) {
    const [entry, increment, mergeBaseCount, floorCount, basis, ...extra] = line.split("\t");
    const row = {
      increment: count(increment) ?? 0,
      mergeBaseCount: mergeBaseCount === "-" ? null : count(mergeBaseCount),
      floorCount: count(floorCount),
      basis,
    };
    if (
      !entry ||
      extra.length > 0 ||
      row.increment <= 0 ||
      row.mergeBaseCount === undefined ||
      row.floorCount === undefined ||
      (row.basis !== "fork-path" && row.basis !== "fork-pins") ||
      rows.has(entry)
    ) {
      throw new Error(`${label}: invalid entry: ${line}`);
    }
    rows.set(entry, {
      increment: row.increment,
      mergeBaseCount: row.mergeBaseCount,
      floorCount: row.floorCount,
      basis: row.basis,
    });
  }
  return { ...parseHeader(source, label), rows };
}

function verifyDerivation(root: string, file: FloorFile, counters: ForkFloorCounters) {
  const problems: string[] = [];
  const countAt = (ref: string, filePath: string) =>
    existsAt(root, ref, filePath) ? counters.countAtRef(ref, filePath) : null;
  for (const [entry, row] of file.rows) {
    const mergeBaseCount = countAt(file.mergeBase, entry);
    const floorCount = countAt(file.floor, entry);
    const recount = `recount: merge-base ${mergeBaseCount ?? "-"}, floor ${floorCount ?? "-"}`;
    if (floorCount === null) {
      problems.push(`${entry}: absent at the floor, so there is nothing to grandfather`);
    } else if (mergeBaseCount !== row.mergeBaseCount || floorCount !== row.floorCount) {
      problems.push(`${entry}: recorded counts differ (${recount})`);
    } else if ((row.basis === "fork-path") !== (mergeBaseCount === null)) {
      problems.push(`${entry}: basis ${row.basis} does not fit the merge-base (${recount})`);
    } else if (row.increment > floorCount - (mergeBaseCount ?? 0)) {
      const derived = floorCount - (mergeBaseCount ?? 0);
      problems.push(
        `${entry}: increment ${row.increment} exceeds count@floor - count@merge-base = ${derived}`,
      );
    }
  }
  return problems;
}

// The sidecar lists every counted line of each fork-pins path at the floor with the class of its
// git blame -M -C commit. That blame is the reviewed proof; each run checks the sidecar still
// describes the floor's bytes and reconciles: upstream pins = count@merge-base, all pins =
// count@floor, fork pins >= the increment.
function verifyProvenance(
  root: string,
  file: FloorFile,
  staged: boolean,
  counters: ForkFloorCounters,
) {
  const pinned = [...file.rows].filter(([, row]) => row.basis === "fork-pins");
  if (pinned.length === 0) {
    return [];
  }
  if (!file.provenance) {
    return [`fork-pins rows need a "# provenance: <path>" sidecar`];
  }
  const label = file.provenance;
  const source = readChecked(root, label, staged);
  const header = parseHeader(source, label);
  if (header.floor !== file.floor || header.mergeBase !== file.mergeBase) {
    return [`${label}: its floor and merge-base headers differ`];
  }
  const problems: string[] = [];
  const pins = new Map<string, { line: number; pins: number; klass: string }[]>();
  for (const line of dataLines(source)) {
    const [entry = "", lineNo, pinCount, klass = ""] = line.split("\t");
    const pin = { line: count(lineNo) ?? 0, pins: count(pinCount) ?? 0, klass };
    if (pin.line <= 0 || pin.pins <= 0 || !PIN_CLASSES.has(klass)) {
      problems.push(`${label}: invalid row: ${line}`);
      continue;
    }
    pins.set(entry, [...(pins.get(entry) ?? []), pin]);
  }
  for (const [entry, row] of pinned) {
    const lines = git(root, ["show", `${file.floor}:${entry}`]).split("\n");
    const rows = pins.get(entry) ?? [];
    for (const pin of rows) {
      const counted = counters.countLine(lines[pin.line - 1] ?? "");
      if (counted !== pin.pins) {
        problems.push(
          `${label}: ${entry}:${pin.line} records ${pin.pins} pins; the floor counts ${counted}`,
        );
      }
    }
    const upstream = rows
      .filter((pin) => pin.klass === "upstream")
      .reduce((sum, pin) => sum + pin.pins, 0);
    const fork = rows
      .filter((pin) => pin.klass !== "upstream")
      .reduce((sum, pin) => sum + pin.pins, 0);
    if (
      upstream !== row.mergeBaseCount ||
      upstream + fork !== row.floorCount ||
      fork < row.increment
    ) {
      problems.push(
        `${label}: ${entry} has ${upstream} upstream + ${fork} fork pins; needs ${row.mergeBaseCount} upstream, ${row.floorCount} in all, at least ${row.increment} fork`,
      );
    }
  }
  return problems;
}

// The previous committed version is HEAD's when the checked file differs from it; otherwise it is
// the first parent's, of the last first-parent commit that changed the file.
function previousVersion(root: string, filePath: string, checked: string) {
  const atHead = existsAt(root, "HEAD", filePath) ? git(root, ["show", "HEAD:" + filePath]) : null;
  if (atHead === null) {
    return { source: null, from: "uncommitted" };
  }
  if (atHead !== checked) {
    return { source: atHead, from: "HEAD" };
  }
  const changed = git(root, [
    "log",
    "-1",
    "--first-parent",
    "--format=%H",
    "HEAD",
    "--",
    filePath,
  ]).trim();
  if (!COMMIT.test(changed)) {
    throw new Error(`${filePath}: no first-parent commit adds it. Failing closed.`);
  }
  const parent = /^parent ([0-9a-f]{40})$/mu.exec(git(root, ["cat-file", "commit", changed]))?.[1];
  if (!parent) {
    return { source: null, from: changed };
  }
  requireCommit(root, filePath, parent, `the previous version's commit (parent of ${changed})`);
  const source = existsAt(root, parent, filePath)
    ? git(root, ["show", `${parent}:${filePath}`])
    : null;
  return { source, from: changed };
}

function verifyShrinkOnly(file: FloorFile, previous: FloorFile) {
  const problems: string[] = [];
  if (previous.floor !== file.floor || previous.mergeBase !== file.mergeBase) {
    problems.push(
      "the floor or merge-base commit changed; a new floor is a new ruling and a new file",
    );
  }
  for (const [entry, row] of file.rows) {
    const before = previous.rows.get(entry)?.increment;
    if (before === undefined) {
      problems.push(`${entry}: not in the previous version; entries may only shrink`);
    } else if (row.increment > before) {
      problems.push(`${entry}: grew ${before} -> ${row.increment}; entries may only shrink`);
    }
  }
  return problems;
}

/** Reads, re-derives and shrink-checks a fork floor; throws listing every problem found. */
export function loadForkFloor(
  root: string,
  floorPath: string,
  options: { staged: boolean } & ForkFloorCounters,
): RatchetForkFloor {
  const checked = readChecked(root, floorPath, options.staged);
  const file = parseForkFloor(checked, floorPath);
  requireCommit(root, floorPath, file.floor, "the floor commit");
  requireCommit(root, floorPath, file.mergeBase, "the merge-base commit");
  const problems: string[] = [];
  if (!isAncestor(root, file.mergeBase, file.floor)) {
    problems.push(`the merge-base ${file.mergeBase} is not an ancestor of the floor`);
  }
  if (!isAncestor(root, file.floor, "HEAD")) {
    problems.push(`the floor ${file.floor} is not in HEAD's history`);
  }
  problems.push(...verifyDerivation(root, file, options));
  problems.push(...verifyProvenance(root, file, options.staged, options));
  const previous = previousVersion(root, floorPath, checked);
  if (previous.source !== null) {
    problems.push(
      ...verifyShrinkOnly(file, parseForkFloor(previous.source, `${floorPath}@${previous.from}`)),
    );
  }
  if (problems.length > 0) {
    throw new Error(
      [`Fork floor ${floorPath} rejected:`, ...problems.map((problem) => "  " + problem)].join(
        "\n",
      ),
    );
  }
  const increments = new Map([...file.rows].map(([entry, row]) => [entry, row.increment]));
  const total = [...increments.values()].reduce((sum, increment) => sum + increment, 0);
  const since =
    previous.source === null
      ? `no previous committed version (${previous.from === "uncommitted" ? previous.from : previous.from.slice(0, 10)})`
      : `none grew since ${previous.from === "HEAD" ? "HEAD" : previous.from.slice(0, 10)}`;
  console.log(
    `Fork floor ${floorPath}: ${increments.size} files, ${total} pins over upstream's allowance ` +
      `(floor ${file.floor.slice(0, 10)}, merge-base ${file.mergeBase.slice(0, 10)}; ${since}).`,
  );
  return { path: floorPath, increments };
}
