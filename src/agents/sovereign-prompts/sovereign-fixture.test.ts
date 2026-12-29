// The fixture's file-surface check (#1321): it reads only the dirs the fixture created, so a
// file it did not create is never opened, and it still reports a leak inside them.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import {
  body,
  expectNoSentinelFilesIn,
  findInSavedState,
  SENTINEL,
  useSovereignTempDirs,
  writeGeneration,
  writeRoot,
} from "./sovereign-fixture.test-support.js";

const ownedDirs = useAutoCleanupTempDirTracker(afterEach);
// Stands in for files the fixture did not create: another test's or another user's.
const outsideDirs = useAutoCleanupTempDirTracker(afterEach);

const within = (dir: string, target: string) =>
  target === dir || target.startsWith(`${dir}${path.sep}`);

describe.skipIf(process.platform === "win32")("sovereign fixture file check", () => {
  it("reads only its own dirs: a sentinel planted outside, or linked from inside, is never opened", () => {
    const owned = ownedDirs.make("openclaw-sovereign-owned-");
    const foreign = outsideDirs.make("openclaw-sovereign-foreign-");
    const planted = path.join(foreign, "planted.md");
    fs.writeFileSync(planted, body("planted"));
    fs.symlinkSync(planted, path.join(owned, "file-link.md"));
    fs.symlinkSync(foreign, path.join(owned, "dir-link"));
    fs.writeFileSync(path.join(owned, "clean.log"), "no sentinel here");
    const read = vi.spyOn(fs, "readFileSync");
    const list = vi.spyOn(fs, "readdirSync");
    try {
      expectNoSentinelFilesIn([owned]);
      const touched = [...read.mock.calls, ...list.mock.calls].map(([target]) => String(target));
      expect(touched.filter((target) => within(foreign, target))).toEqual([]);
      expect(touched.filter((target) => !within(owned, target))).toEqual([]);
      expect(touched).toContain(path.join(owned, "clean.log"));
    } finally {
      read.mockRestore();
      list.mockRestore();
    }
  });

  it("reports a sentinel a product path wrote, and skips the fixture's own roots", () => {
    const owned = ownedDirs.make("openclaw-sovereign-owned-");
    writeRoot(path.join(owned, "sovereign", "systemprompts"));
    // A case may move a generation it wrote; it stays a fixture source.
    writeGeneration(path.join(owned, ".staging-1"));
    fs.renameSync(path.join(owned, ".staging-1"), path.join(owned, "published"));
    expectNoSentinelFilesIn([owned]);
    const leak = path.join(owned, "sessions", "transcript.jsonl");
    fs.mkdirSync(path.dirname(leak));
    fs.writeFileSync(leak, JSON.stringify({ system: SENTINEL }));
    expect(() => expectNoSentinelFilesIn([owned])).toThrow(leak);
  });

  it("finds a sentinel in every form a store can hold it, and none in the fixture's roots", () => {
    const owned = ownedDirs.make("openclaw-sovereign-owned-");
    writeRoot(path.join(owned, "sovereign", "systemprompts"));
    const text = JSON.stringify({ system: `before ${SENTINEL} after` });
    const forms = {
      utf8: Buffer.from(text),
      utf16: Buffer.from(text, "utf16le"),
      base64: Buffer.from(Buffer.from(text).toString("base64")),
      zstd: zlib.zstdCompressSync(text),
      brotli: zlib.brotliCompressSync(text),
      gzip: zlib.gzipSync(text),
      deflate: zlib.deflateSync(text),
    };
    expect(findInSavedState(owned, SENTINEL).found).toEqual([]);
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(path.join(owned, "store.sqlite"));
    db.exec("CREATE TABLE saved (form TEXT, data BLOB)");
    db.exec("CREATE VIRTUAL TABLE words USING fts5(text, content='')");
    for (const [form, data] of Object.entries(forms)) {
      fs.writeFileSync(path.join(owned, form), data);
      db.prepare("INSERT INTO saved VALUES (?, ?)").run(form, data);
    }
    db.prepare("INSERT INTO words (rowid, text) VALUES (1, ?)").run(text);
    db.close();
    const { found, rows } = findInSavedState(owned, SENTINEL);
    expect(rows).toBeGreaterThanOrEqual(Object.keys(forms).length);
    for (const form of Object.keys(forms)) {
      expect(found).toContainEqual({ place: form, forms: expect.arrayContaining([form]) });
      expect(found).toContainEqual({
        place: "store.sqlite:saved.data",
        forms: expect.arrayContaining([form]),
      });
    }
    expect(found).toContainEqual({ place: "store.sqlite:words", forms: ["search-index"] });
  });

  it("checks each test's dirs before removing them, and removes them when the check fails", () => {
    let afterTest: () => void = () => {};
    const dirs = useSovereignTempDirs((cleanup) => {
      afterTest = cleanup;
    });
    const dir = dirs.make("openclaw-sovereign-hook-");
    fs.writeFileSync(path.join(dir, "leak.txt"), SENTINEL);
    expect(afterTest).toThrow(path.join(dir, "leak.txt"));
    expect(fs.existsSync(dir)).toBe(false);
  });
});
