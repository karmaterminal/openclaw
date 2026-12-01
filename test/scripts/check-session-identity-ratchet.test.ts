import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { countSessionIdentityPins, main } from "../../scripts/check-session-identity-ratchet.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

it("distinguishes ID presence and type checks from identity comparisons", () => {
  const cases: [string, number][] = [
    ["target.sessionId !== undefined", 0],
    ["undefined !== target.sessionId", 0],
    ["target.sessionId === null", 0],
    ["null === target.sessionId", 0],
    ['typeof entry.sessionId === "string"', 0],
    ['typeof origin.runId !== "string"', 0],
    ["typeof target.generation === 'number'", 0],
    ['typeof target.sessionId === "string" && previous.sessionId === target.sessionId', 2],
    ['typeof target.sessionId === "identity"', 1],
    ['typeof expectedSessionId === "string"', 1],
    ["target.sessionId !== undefined && previous.sessionId === target.sessionId", 2],
    ["target.sessionId === undefinedId", 1],
    ["target.sessionId === value.undefined", 1],
    ["value.undefined === target.sessionId", 1],
    ["target.sessionId === undefined.sessionId", 2],
    ["expectedSessionId !== undefined", 1],
    ["generation !== undefined && generation !== captured", 1],
    ['throw new Error("session was replaced")', 1],
  ];
  for (const [source, expected] of cases) {
    expect(countSessionIdentityPins(source), source).toBe(expected);
  }
});

it("accepts a presence guard without allowing additional identity comparisons", () => {
  const root = tempDirs.make("openclaw-session-identity-");
  const { write } = fixtureFiles(root);
  const sourcePath = "src/feature/example.ts";
  const comparison = "previous.sessionId === target.sessionId";
  write(sourcePath, "export const matches = " + comparison + ";\n");
  write("config/session-identity-allowlist.txt", sourcePath + "\t2\n");
  for (const args of [["init"], ["add", "."], ["commit", "-m", "fixture"]]) {
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: root,
      env: createNestedGitEnv(),
      stdio: "ignore",
    });
  }
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  write(
    sourcePath,
    "export const matches = target.sessionId !== undefined && " + comparison + ";\n",
  );
  const result = main(root, ["--base", "HEAD"]);
  expect(result, JSON.stringify(errors.mock.calls)).toBe(0);
  expect(errors).not.toHaveBeenCalled();
  write(
    sourcePath,
    "export const matches = target.sessionId !== undefined && " +
      comparison +
      " && target.sessionId !== other;\n",
  );
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining("src/feature/example.ts: 3 > 2"));
});

it.each([30, 10])("funds the capped custody transfer from %s actual base pins", (baseCount) => {
  const root = tempDirs.make("openclaw-session-transfer-");
  const { write } = fixtureFiles(root);
  const caller = "src/agents/subagents/registry/subagent-registry-requester-yield.ts";
  const owner = "src/agents/subagents/registry/subagent-requester-turn-custody.ts";
  const unrelated = "src/feature/unrelated.ts";
  const baseline = "config/session-identity-allowlist.txt";
  const comparison = "entry.requesterTurnRunId === runId;\n";
  write(caller, comparison.repeat(baseCount / 2));
  write(owner, "export {};\n");
  write(unrelated, "export {};\n");
  write(baseline, `${caller}\t30\n`);
  for (const args of [["init"], ["add", "."], ["commit", "-m", "fixture"]]) {
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: root,
      env: createNestedGitEnv(),
      stdio: "ignore",
    });
  }
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  write(caller, comparison.repeat(5));
  write(owner, comparison);
  write(baseline, `${caller}\t10\n${owner}\t2\n`);
  expect(main(root, ["--base", "HEAD"]), JSON.stringify(errors.mock.calls)).toBe(
    baseCount === 30 ? 0 : 1,
  );
  if (baseCount === 30) {
    expect(errors).not.toHaveBeenCalled();
  } else {
    expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${owner}: 2 > 0`));
  }

  errors.mockClear();
  write(caller, comparison.repeat(15));
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${owner}: 2 > 0`));
  write(caller, comparison.repeat(5));

  errors.mockClear();
  write(owner, comparison.repeat(2));
  write(baseline, `${caller}\t10\n${owner}\t4\n`);
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(
    expect.stringContaining(`${owner}: 4 > ${baseCount === 30 ? 2 : 0}`),
  );

  write(owner, comparison);
  for (const callerCount of [28, 30]) {
    errors.mockClear();
    write(caller, comparison.repeat(callerCount / 2));
    write(baseline, `${caller}\t${callerCount}\n${owner}\t2\n`);
    expect(main(root, ["--base", "HEAD"])).toBe(1);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${owner}: 2 > 0`));
  }

  write(caller, comparison.repeat(5));
  errors.mockClear();
  write(unrelated, comparison);
  write(baseline, `${caller}\t10\n${owner}\t2\n${unrelated}\t2\n`);
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${unrelated}: 2 > 0`));
});

it("funds transfers only from pins removed at verified rename destinations", () => {
  const root = tempDirs.make("openclaw-session-transfer-rename-");
  const { write } = fixtureFiles(root);
  const caller = "src/feature/old-reader.ts";
  const renamed = "src/feature/new-reader.ts";
  const unchanged = "src/feature/other-reader.ts";
  const owner = "src/agents/subagents/registry/subagent-requester-turn-custody.ts";
  const baseline = "config/session-identity-allowlist.txt";
  const comparison = "entry.requesterTurnRunId === runId;\n";
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: root,
      env: createNestedGitEnv(),
      stdio: "ignore",
    });
  write(caller, comparison.repeat(5));
  write(unchanged, comparison.repeat(3));
  write(owner, "export {};\n");
  write(baseline, `${caller}\t10\n${unchanged}\t6\n`);
  git("init");
  git("add", ".");
  git("commit", "-m", "fixture");
  git("mv", caller, renamed);
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});

  write(baseline, `${renamed}\t10\n${unchanged}\t6\n`);
  expect(main(root, ["--base", "HEAD"]), JSON.stringify(errors.mock.calls)).toBe(0);
  expect(errors).not.toHaveBeenCalled();

  write(owner, comparison);
  write(baseline, `${renamed}\t10\n${unchanged}\t2\n${owner}\t2\n`);
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${owner}: 2 > 0`));

  errors.mockClear();
  write(renamed, comparison.repeat(3));
  write(baseline, `${renamed}\t6\n${unchanged}\t6\n${owner}\t2\n`);
  expect(main(root, ["--base", "HEAD"]), JSON.stringify(errors.mock.calls)).toBe(0);
  expect(errors).not.toHaveBeenCalled();
});

// Fork-only: the opt-in cont-v8 floor (scripts/lib/fork-floor.mts). A merge-base, a fork floor
// adding one pin line to upstream's file plus a fork-only file, and a head carrying the floor file.
function forkFloorFixture() {
  const root = tempDirs.make("openclaw-session-fork-floor-");
  const { write, read } = fixtureFiles(root);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: root,
      env: createNestedGitEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  const pin = "entry.runId === runId;\n"; // 2 pins
  const paths = {
    shared: "src/feature/shared.ts",
    forkOnly: "src/feature/fork-only.ts",
    other: "src/feature/other.ts",
    floor: "config/fork-floor/session-identity.tsv",
    provenance: "config/fork-floor/session-identity.provenance.tsv",
  };
  write(paths.shared, pin);
  write(paths.other, pin);
  write("config/session-identity-allowlist.txt", `${paths.other}\t2\n${paths.shared}\t2\n`);
  git("init");
  git("add", ".");
  git("commit", "-m", "merge-base");
  const mergeBase = git("rev-parse", "HEAD");
  write(paths.shared, pin + pin);
  write(paths.forkOnly, pin);
  git("add", ".");
  git("commit", "-m", "fork floor");
  const floor = git("rev-parse", "HEAD");
  const header = `# floor: ${floor}\n# merge-base: ${mergeBase}\n`;
  const writeFloor = (rows: string[]) =>
    write(paths.floor, `${header}# provenance: ${paths.provenance}\n${rows.join("\n")}\n`);
  const rows = {
    forkOnly: `${paths.forkOnly}\t2\t-\t2\tfork-path`,
    shared: `${paths.shared}\t2\t2\t4\tfork-pins`,
  };
  write(
    paths.provenance,
    `${header}${paths.shared}\t1\t2\tupstream\t${mergeBase}\t-\n${paths.shared}\t2\t2\tfork\t${floor}\t-\n`,
  );
  writeFloor([rows.forkOnly, rows.shared]);
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const base = ["--base", mergeBase, "--no-merge-base"];
  const withFloor = [...base, "--fork-floor", paths.floor];
  const reported = () => errors.mock.calls.map((call) => String(call[0])).join("\n");
  return {
    root,
    write,
    read,
    git,
    pin,
    paths,
    rows,
    writeFloor,
    errors,
    base,
    withFloor,
    reported,
  };
}

it("adds the fork floor to upstream's allowance only when asked, and only for listed paths", () => {
  const {
    root,
    write,
    read,
    git,
    pin,
    paths,
    rows,
    writeFloor,
    errors,
    base,
    withFloor,
    reported,
  } = forkFloorFixture();
  const log = vi.mocked(console.log);

  // Before the floor is committed: an entry above count@floor - count@merge-base is refused.
  writeFloor([rows.forkOnly, `${paths.shared}\t3\t2\t4\tfork-pins`]);
  expect(main(root, withFloor)).toBe(1);
  expect(reported()).toContain(
    `${paths.shared}: increment 3 exceeds count@floor - count@merge-base = 2`,
  );
  writeFloor([rows.forkOnly, rows.shared]);
  git("add", ".");
  git("commit", "-m", "head");

  // Without the flag the floor file is ignored: upstream's ratchet and its exact output.
  errors.mockClear();
  expect(main(root, base)).toBe(1);
  expect(errors.mock.calls[0]?.[0]).toBe(
    [
      "Session identity pins exceed the per-file allowlist:",
      `  ${paths.forkOnly}: 2 > 0`,
      `  ${paths.shared}: 4 > 2`,
    ].join("\n"),
  );

  // With it, both listed paths are admitted at exactly upstream's allowance + their increment.
  errors.mockClear();
  log.mockClear();
  expect(main(root, withFloor), reported()).toBe(0);
  expect(errors).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining(`Fork floor ${paths.floor}: 2 files, 4 pins over upstream's allowance`),
  );
  expect(log).toHaveBeenCalledWith("Session identity ratchet OK: 3 files, 8 grandfathered pins.");

  // A path the floor does not list stays under upstream's rule alone.
  write(paths.other, pin + pin);
  expect(main(root, withFloor)).toBe(1);
  expect(reported()).toContain(`${paths.other}: 4 > 2`);
  write(paths.other, pin);

  // A listed path gets no more than its increment.
  errors.mockClear();
  write(paths.forkOnly, pin + pin);
  expect(main(root, withFloor)).toBe(1);
  expect(reported()).toContain(`${paths.forkOnly}: 4 > 2`);
  write(paths.forkOnly, pin);

  // Pruning would write fork debt into upstream's allowlist.
  errors.mockClear();
  const allowlist = read("config/session-identity-allowlist.txt");
  expect(main(root, ["--fork-floor", paths.floor, "--prune"])).toBe(1);
  expect(reported()).toContain(`--prune cannot be combined with ${paths.floor}`);
  expect(read("config/session-identity-allowlist.txt")).toBe(allowlist);
});

it("keeps the fork floor shrink-only and fails closed without its history", () => {
  const { root, write, git, pin, paths, rows, writeFloor, errors, withFloor, reported } =
    forkFloorFixture();
  git("add", ".");
  git("commit", "-m", "head");

  // The fork pin goes away: its floor entry is stale and must shrink by itself.
  write(paths.shared, pin);
  expect(main(root, withFloor)).toBe(1);
  expect(reported()).toContain(
    `Shrink ${paths.floor} entries one at a time:\n  ${paths.shared}: 0 < 2`,
  );
  writeFloor([rows.forkOnly]);
  git("commit", "-am", "shrink the floor");
  errors.mockClear();
  expect(main(root, withFloor), reported()).toBe(0);

  // Growing back is refused, uncommitted (against HEAD) and committed (against its parent).
  write(paths.shared, pin + pin);
  writeFloor([rows.forkOnly, rows.shared]);
  expect(main(root, withFloor)).toBe(1);
  expect(reported()).toContain(
    `${paths.shared}: not in the previous version; entries may only shrink`,
  );
  git("commit", "-am", "regrow the floor");
  errors.mockClear();
  expect(main(root, withFloor)).toBe(1);
  expect(reported()).toContain(
    `${paths.shared}: not in the previous version; entries may only shrink`,
  );

  // A shallow clone lacks the floor commit: refused, never skipped.
  const shallow = tempDirs.make("openclaw-session-fork-floor-shallow-");
  execFileSync("git", ["clone", "--quiet", "--depth", "1", `file://${root}`, shallow], {
    env: createNestedGitEnv(),
    stdio: "ignore",
  });
  errors.mockClear();
  expect(main(shallow, withFloor)).toBe(1);
  expect(reported()).toMatch(
    /the floor commit [0-9a-f]{40} is not in this clone .*Failing closed/su,
  );
});

// #1001 O3 (🌊, 2026-12-01 10:43Z): exactly the loader's two generation-id checks are excepted,
// each by its fingerprint; any third check, copy, edit or other file still turns the ratchet red.
// Driven only through the ratchet's own entry (`main`, as the CLI runs it) on a fixture repo
// holding the real loader.ts bytes, so the verdicts are the ratchet's, before and after.
it("excepts exactly the two fingerprinted loader generation-id checks", () => {
  const loaderPath = "src/agents/sovereign-prompts/loader.ts";
  const loader = fs.readFileSync(loaderPath, "utf8");
  const root = tempDirs.make("openclaw-session-identity-exception-");
  const { write } = fixtureFiles(root);
  write("config/session-identity-allowlist.txt", "");
  write("src/feature/existing.ts", "export {};\n");
  for (const args of [["init"], ["add", "."], ["commit", "-m", "base"]]) {
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: root,
      env: createNestedGitEnv(),
      stdio: "ignore",
    });
  }
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const run = (source: string, file = loaderPath) => {
    logs.mockClear();
    errors.mockClear();
    write(file, source);
    // The ratchet greps tracked files only.
    execFileSync("git", ["add", file], { cwd: root, env: createNestedGitEnv(), stdio: "ignore" });
    return main(root, ["--base", "HEAD"]);
  };
  const expectRed = (source: string, row: string, file = loaderPath) => {
    expect(run(source, file)).toBe(1);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining(row));
  };

  // The loader as shipped: both checks excepted, nothing else pinned.
  expect(run(loader), JSON.stringify(errors.mock.calls)).toBe(0);
  expect(errors).not.toHaveBeenCalled();
  expect(logs).toHaveBeenCalledWith(expect.stringContaining("Session identity ratchet OK"));
  // A third session-identity check in the loader still counts.
  const third = "export const sameSession = (a: string, b: string) => a === b;\n";
  expectRed(loader + third.replace("a === b", "a.sessionId === b"), `${loaderPath}: 1 > 0`);
  // An exact copy of an excepted block (same function, same context) matches twice, so neither
  // copy is admitted: only the readManifest check stays excepted.
  const recheck = "    if (current === generation) {\n      return snapshot;\n    }\n";
  expectRed(loader.replace(recheck, recheck.repeat(2)), "loader.ts: 2 > 0");
  // An edited context or line no longer matches its fingerprint.
  expectRed(
    loader.replace("      return snapshot;\n    }", "      return undefined;\n    }"),
    "loader.ts: 1 > 0",
  );
  expectRed(loader.replace("current === generation", "generation === current"), "loader.ts: 1 > 0");
  // The same text in any other file is not excepted.
  run(loader);
  expectRed(loader, "src/feature/copy.ts: 2 > 0", "src/feature/copy.ts");
});
