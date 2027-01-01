import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyGatewayStartHold } from "../../infra/gateway-start-hold.js";
import {
  getGatewayStartHold,
  releaseGatewayStartAdmission,
  resetGatewayWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { defaultRuntime } from "../../runtime.js";
import { withTempDir } from "../../test-utils/temp-dir.js";
import { addGatewayStartHoldCommand } from "./register-start-hold.js";

const closed = '{"version":1,"state":"closed","id":"update-1"}';
const open = closed.replace("closed", "open");

function letGo() {
  const hold = getGatewayStartHold();
  if (hold) {
    releaseGatewayStartAdmission(hold);
  }
  resetGatewayWorkAdmission();
}

function snapshot(dir: string) {
  return fs.readdirSync(dir).map((name) => {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    return [
      name,
      stat.ino,
      stat.size,
      stat.mtimeMs,
      stat.isFile() && fs.readFileSync(file, "utf8"),
    ];
  });
}

describe("gateway start-hold", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    letGo();
  });

  it.each([
    {
      name: "closed",
      record: closed,
      code: 0,
      state: "closed",
      says: `The record at $FILE is closed with id update-1.`,
    },
    {
      name: "closed with the expected ID",
      record: closed,
      expectId: "update-1",
      code: 0,
      state: "closed",
      says: `The record at $FILE is closed and matches update-1.`,
    },
    {
      name: "closed with another ID",
      record: closed,
      expectId: "update-2",
      code: 1,
      state: "closed",
      says: `The record at $FILE is closed with id update-1, not "update-2".`,
    },
    {
      name: "closed with an empty expected ID",
      record: closed,
      expectId: "",
      code: 1,
      state: "closed",
      says: `The record at $FILE is closed with id update-1, not "".`,
    },
    { name: "open", record: open, code: 1, state: "open", says: `The record at $FILE is open.` },
    {
      name: "open with the expected ID",
      record: open,
      expectId: "update-1",
      code: 1,
      state: "open",
      says: `The record at $FILE is open.`,
    },
    { name: "missing", code: 1, state: "absent", says: `There is no record at $FILE.` },
    {
      name: "missing, but named by the variable",
      named: true,
      code: 1,
      state: "unusable",
      says: `The record at $FILE cannot be used: the record named by OPENCLAW_START_HOLD_FILE is missing.`,
    },
    {
      name: "closed and named by the variable",
      record: closed,
      named: true,
      code: 0,
      state: "closed",
      says: `The record at $FILE is closed with id update-1.`,
    },
    {
      name: "a link",
      record: closed,
      link: true,
      code: 1,
      state: "unusable",
      says: `The record at $FILE cannot be used: the record cannot be read (ELOOP).`,
    },
    {
      name: "too large",
      record: closed + " ".repeat(5_000),
      code: 1,
      state: "unusable",
      says: `The record at $FILE cannot be used: the record is not a small regular file.`,
    },
    {
      name: "broken JSON",
      record: '{"version":1,"state":"cl',
      code: 1,
      state: "unusable",
      says: `The record at $FILE cannot be used: the record is not valid.`,
    },
  ])(
    "says what the record is, and a start obeys it, when it is $name",
    async ({ record, named, link, expectId, code, state, says }) => {
      await withTempDir("openclaw-start-hold-cli-", async (dir) => {
        const file = path.join(dir, named ? "elsewhere.json" : "gateway-start-hold.json");
        if (record !== undefined) {
          const target = link ? path.join(dir, "target.json") : file;
          fs.writeFileSync(target, record);
          if (link) {
            fs.symlinkSync(target, file);
          }
        }
        vi.stubEnv("OPENCLAW_STATE_DIR", dir);
        vi.stubEnv("OPENCLAW_START_HOLD_FILE", named ? file : undefined);
        const before = snapshot(dir);
        const json = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
        const text = vi.spyOn(defaultRuntime, "writeStdout").mockImplementation(() => {});
        const exit = vi.spyOn(defaultRuntime, "exit").mockImplementation(() => {});
        const run = async (...args: string[]) => {
          const program = new Command();
          addGatewayStartHoldCommand(program);
          const expected = expectId === undefined ? [] : ["--expect-id", expectId];
          await program.parseAsync(["start-hold", ...expected, ...args], { from: "user" });
        };

        await run("--json");
        await run();
        expect(exit.mock.calls).toEqual(code === 0 ? [] : [[code], [code]]);
        const summary = says.replace("$FILE", file);
        const result = json.mock.calls[0]?.[0];
        expect(result).toMatchObject({
          ok: code === 0,
          path: file,
          pathFromEnv: named === true,
          state,
          summary,
        });
        expect(result).not.toHaveProperty("held");
        expect((result as { id?: string }).id).toBe(
          state === "closed" || state === "open" ? "update-1" : undefined,
        );
        expect(text.mock.calls.flat()).toEqual([
          summary,
          named
            ? "OPENCLAW_START_HOLD_FILE names this path."
            : "This is the default path: OPENCLAW_START_HOLD_FILE is not set.",
        ]);
        expect(snapshot(dir)).toEqual(before);

        applyGatewayStartHold();
        expect(Boolean(getGatewayStartHold())).toBe(state === "closed" || state === "unusable");
      });
    },
  );
});
