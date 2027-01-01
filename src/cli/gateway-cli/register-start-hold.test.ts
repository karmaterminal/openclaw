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
    { name: "closed", record: closed, code: 0, state: "closed" },
    {
      name: "closed with the expected ID",
      record: closed,
      expectId: "update-1",
      code: 0,
      state: "closed",
    },
    {
      name: "closed with another ID",
      record: closed,
      expectId: "update-2",
      code: 1,
      state: "closed",
    },
    {
      name: "closed with an empty expected ID",
      record: closed,
      expectId: "",
      code: 1,
      state: "closed",
    },
    { name: "open", record: open, code: 1, state: "open" },
    {
      name: "open with the expected ID",
      record: open,
      expectId: "update-1",
      code: 1,
      state: "open",
    },
    { name: "missing", code: 1, state: "absent" },
    {
      name: "missing, but named by the variable",
      named: true,
      code: 1,
      state: "unusable",
      reason: "is missing",
    },
    {
      name: "closed and named by the variable",
      record: closed,
      named: true,
      code: 0,
      state: "closed",
    },
    {
      name: "a link",
      record: closed,
      link: true,
      code: 1,
      state: "unusable",
      reason: "cannot be read",
    },
    {
      name: "too large",
      record: closed + " ".repeat(5_000),
      code: 1,
      state: "unusable",
      reason: "not a small regular file",
    },
    {
      name: "broken JSON",
      record: '{"version":1,"state":"cl',
      code: 1,
      state: "unusable",
      reason: "not valid",
    },
  ])(
    "says what the real start does when the record is $name",
    async ({ record, named, link, expectId, code, state, reason }) => {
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
        const result = json.mock.calls[0]?.[0] as { held: boolean; id?: string; summary: string };
        expect(result).toMatchObject({
          ok: code === 0,
          path: file,
          pathFromEnv: named === true,
          state,
          ...(reason ? { reason: expect.stringContaining(reason) } : {}),
        });
        expect(result.id).toBe(state === "closed" || state === "open" ? "update-1" : undefined);
        const output = text.mock.calls.flat().join("\n");
        expect(output).toContain(file);
        expect(output).toContain(`State: ${state}`);
        expect(output).toContain(result.summary);
        expect(snapshot(dir)).toEqual(before);

        applyGatewayStartHold();
        expect(Boolean(getGatewayStartHold())).toBe(result.held);
      });
    },
  );
});
