import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  beginGatewayRootWorkAdmissionWhenOpen,
  getGatewayStartHold,
  isGatewayWorkAdmissionClosed,
  markGatewayRestartDraining,
  releaseGatewayStartAdmission,
  resetGatewayWorkAdmission,
  tryBeginGatewayIndependentRootWorkAdmission,
  tryBeginGatewayRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { applyGatewayStartHold, openGatewayStartHold } from "./gateway-start-hold.js";
import {
  getGatewaySuspendStatus,
  prepareGatewaySuspend,
  resetGatewaySuspendCoordinatorForLifecycleRestart,
  resumeGatewaySuspend,
} from "./gateway-suspend-coordinator.js";

const closed = { version: 1, state: "closed", id: "update-1" };

async function withState(
  run: (state: {
    env: NodeJS.ProcessEnv;
    file: string;
    write: (value: unknown) => void;
    read: () => unknown;
  }) => Promise<void> | void,
) {
  await withTempDir("openclaw-start-hold-", async (dir) => {
    const file = path.join(dir, "gateway-start-hold.json");
    await run({
      env: { OPENCLAW_STATE_DIR: dir },
      file,
      write: (value) =>
        fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value)),
      read: () => JSON.parse(fs.readFileSync(file, "utf8")),
    });
  });
}

function letGo() {
  const hold = getGatewayStartHold();
  if (hold) {
    releaseGatewayStartAdmission(hold);
  }
  resetGatewayWorkAdmission();
}

describe("gateway start hold", () => {
  beforeEach(letGo);
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    letGo();
  });

  it("starts normally without a record and with an open one", async () => {
    await withState(({ env, write }) => {
      applyGatewayStartHold(env);
      expect(isGatewayWorkAdmissionClosed()).toBe(false);
      write({ ...closed, state: "open" });
      applyGatewayStartHold(env);
      expect(isGatewayWorkAdmissionClosed()).toBe(false);
    });
  });

  it.each([
    ["empty", ""],
    ["cut off", '{"version":1,"state":"op'],
    ["another version", { ...closed, state: "open", version: 2 }],
    ["an unknown state", { ...closed, state: "Open" }],
    ["no id", { version: 1, state: "open" }],
    ["an extra field", { ...closed, state: "open", note: "x" }],
    ["too large", JSON.stringify({ ...closed, state: "open" }) + " ".repeat(5_000)],
  ])("stays closed when the record is %s, and no command opens it", async (_name, value) => {
    await withState(({ env, write }) => {
      write(value);
      applyGatewayStartHold(env);
      expect(isGatewayWorkAdmissionClosed()).toBe(true);
      expect(openGatewayStartHold("update-1").ok).toBe(false);
      expect(isGatewayWorkAdmissionClosed()).toBe(true);
    });
  });

  it("stays closed when the record is a link, a folder or missing although it was named", async () => {
    await withState(({ env, file, write }) => {
      const elsewhere = `${file}.elsewhere`;
      fs.writeFileSync(elsewhere, JSON.stringify({ ...closed, state: "open" }));
      fs.symlinkSync(elsewhere, file);
      applyGatewayStartHold(env);
      expect(isGatewayWorkAdmissionClosed()).toBe(true);
      letGo();
      fs.unlinkSync(file);
      fs.mkdirSync(file);
      applyGatewayStartHold(env);
      expect(isGatewayWorkAdmissionClosed()).toBe(true);
      letGo();
      fs.rmdirSync(file);
      applyGatewayStartHold({ ...env, OPENCLAW_START_HOLD_FILE: file });
      expect(isGatewayWorkAdmissionClosed()).toBe(true);
      write(closed);
      expect(openGatewayStartHold("update-1").ok).toBe(true);
    });
  });

  it("lets nothing start and is not opened by time, suspension or an in-process restart", async () => {
    vi.useFakeTimers();
    await withState(async ({ env, write, read }) => {
      write(closed);
      applyGatewayStartHold(env);
      const started = vi.fn();
      const stop = new AbortController();
      const waiting = beginGatewayRootWorkAdmissionWhenOpen("test", stop.signal).then(
        started,
        () => {},
      );
      const isClosed = () => {
        expect(tryBeginGatewayRootWorkAdmission("test")).toBeNull();
        expect(tryBeginGatewayIndependentRootWorkAdmission("test")).toBeNull();
        expect(started).not.toHaveBeenCalled();
      };
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      isClosed();
      const resumeScheduling = vi.fn();
      expect(
        prepareGatewaySuspend({ requestId: "r", pauseScheduling: vi.fn(), resumeScheduling }),
      ).toMatchObject({ status: "busy" });
      expect(resumeGatewaySuspend("update-1")).toEqual({
        ok: false,
        reason: "suspension-mismatch",
      });
      expect(getGatewaySuspendStatus("x").status).toBe("running");
      isClosed();
      resetGatewaySuspendCoordinatorForLifecycleRestart();
      resetGatewayWorkAdmission();
      write({ ...closed, state: "open" });
      applyGatewayStartHold(env);
      await vi.advanceTimersByTimeAsync(1_000);
      isClosed();
      write(closed);
      expect(read()).toEqual(closed);
      stop.abort();
      await waiting;
    });
  });

  it("opens only for the named record and saves that before any work starts", async () => {
    await withState(async ({ env, write, read }) => {
      write(closed);
      applyGatewayStartHold(env);
      let atStart: unknown;
      const waiting = beginGatewayRootWorkAdmissionWhenOpen("test").then((lease) => {
        atStart = read();
        lease.release();
      });
      expect(openGatewayStartHold("update-2")).toMatchObject({ ok: false });
      expect(read()).toEqual(closed);
      expect(openGatewayStartHold("update-1").ok).toBe(true);
      await waiting;
      expect(atStart).toEqual({ ...closed, state: "open" });
      applyGatewayStartHold(env);
      expect(isGatewayWorkAdmissionClosed()).toBe(false);
    });
  });

  it.each([
    { fails: "saving the record", call: "fsyncSync", passes: 0, nextStartHeld: true },
    { fails: "putting it in place", call: "renameSync", passes: 0, nextStartHeld: true },
    { fails: "confirming it", call: "fsyncSync", passes: 1, nextStartHeld: false },
  ] as const)(
    "stays closed when $fails fails, tells what the next start does, and can be repeated",
    async ({ call, passes, nextStartHeld }) => {
      await withState(({ env, write, read }) => {
        write(closed);
        applyGatewayStartHold(env);
        let calls = 0;
        const failing = vi.spyOn(fs, call).mockImplementation(() => {
          if (calls++ >= passes) {
            throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
          }
        });
        const opened = openGatewayStartHold("update-1");
        expect(opened).toMatchObject({
          ok: false,
          error: { reason: expect.stringContaining("ENOSPC") },
        });
        expect(!opened.ok && opened.error.reason.includes("next start may be open")).toBe(
          !nextStartHeld,
        );
        expect(isGatewayWorkAdmissionClosed()).toBe(true);
        failing.mockRestore();
        const left = read();
        expect(openGatewayStartHold("update-1").ok).toBe(true);
        expect(isGatewayWorkAdmissionClosed()).toBe(false);
        // A fresh process instead of the repeat: it knows only the record that was left.
        letGo();
        write(left);
        applyGatewayStartHold(env);
        expect(isGatewayWorkAdmissionClosed()).toBe(nextStartHeld);
      });
    },
  );

  it("does not open while the Gateway is stopping", async () => {
    await withState(({ env, write, read }) => {
      write(closed);
      applyGatewayStartHold(env);
      markGatewayRestartDraining("stop (SIGTERM)");
      expect(openGatewayStartHold("update-1").ok).toBe(false);
      expect(read()).toEqual(closed);
    });
  });
});
