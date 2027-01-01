import fs from "node:fs";
import path from "node:path";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { err as resultError, ok, type Result } from "@openclaw/normalization-core/result";
import { resolveStateDir } from "../config/paths.js";
import {
  getGatewayStartHold,
  holdGatewayStartAdmission,
  isGatewayRestartDraining,
  releaseGatewayStartAdmission,
} from "../process/gateway-work-admission.js";

/** Names the record explicitly. When set, a missing record holds the start as well. */
const START_HOLD_FILE_ENV = "OPENCLAW_START_HOLD_FILE";
const START_HOLD_FILE_NAME = "gateway-start-hold.json";
const START_HOLD_MAX_BYTES = 4_096;
const START_HOLD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

type StartHoldRecord = { version: 1; state: "closed" | "open"; id: string };
type StartHoldRead =
  | { status: "absent" }
  | { status: "record"; record: StartHoldRecord }
  | { status: "unusable"; reason: string };

function resolveGatewayStartHoldPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env[START_HOLD_FILE_ENV]?.trim();
  return explicit ? path.resolve(explicit) : path.join(resolveStateDir(env), START_HOLD_FILE_NAME);
}

function parseStartHold(raw: string): StartHoldRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { version, state, id, ...rest } = value;
  return version === 1 &&
    (state === "closed" || state === "open") &&
    typeof id === "string" &&
    START_HOLD_ID.test(id) &&
    Object.keys(rest).length === 0
    ? { version, state, id }
    : undefined;
}

function readStartHold(file: string, required: boolean): StartHoldRead {
  let descriptor: number | undefined;
  try {
    // A link could point at a record that belongs to another tree.
    descriptor = fs.openSync(
      file,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > START_HOLD_MAX_BYTES) {
      return { status: "unusable", reason: "the record is not a small regular file" };
    }
    const record = parseStartHold(fs.readFileSync(descriptor, "utf8"));
    return record
      ? { status: "record", record }
      : { status: "unusable", reason: "the record is not valid" };
  } catch (error) {
    const code = extractErrorCode(error) ?? "unknown error";
    if (code === "ENOENT") {
      return required
        ? { status: "unusable", reason: `the record named by ${START_HOLD_FILE_ENV} is missing` }
        : { status: "absent" };
    }
    return { status: "unusable", reason: `the record cannot be read (${code})` };
  } finally {
    if (descriptor !== undefined) {
      fs.closeSync(descriptor);
    }
  }
}

/**
 * Runs before a start can claim work. Only a missing or explicitly open record lets it through;
 * anything unclear keeps it closed. An existing hold of this process is never lifted here.
 */
export function applyGatewayStartHold(env: NodeJS.ProcessEnv = process.env): void {
  const file = resolveGatewayStartHoldPath(env);
  const read = readStartHold(file, Boolean(env[START_HOLD_FILE_ENV]?.trim()));
  if (read.status === "absent" || (read.status === "record" && read.record.state === "open")) {
    return;
  }
  holdGatewayStartAdmission({
    file,
    ...(read.status === "record" ? { id: read.record.id } : { problem: read.reason }),
  });
}

type NextGatewayStart = { path: string; pathFromEnv: boolean } & (
  | { state: "closed"; held: true; id: string }
  | { state: "open"; held: false; id: string }
  | { state: "absent"; held: false }
  | { state: "unusable"; held: true; reason: string }
);

/** Says what applyGatewayStartHold would do in a new process with this environment. Only reads. */
export function inspectNextGatewayStart(env: NodeJS.ProcessEnv = process.env): NextGatewayStart {
  const pathFromEnv = Boolean(env[START_HOLD_FILE_ENV]?.trim());
  const file = resolveGatewayStartHoldPath(env);
  const source = { path: file, pathFromEnv };
  const read = readStartHold(file, pathFromEnv);
  if (read.status === "absent") {
    return { ...source, state: "absent", held: false };
  }
  if (read.status === "unusable") {
    return { ...source, state: "unusable", held: true, reason: read.reason };
  }
  const { state, id } = read.record;
  return state === "open"
    ? { ...source, state, held: false, id }
    : { ...source, state, held: true, id };
}

function syncDirectory(directory: string): void {
  if (process.platform === "win32") {
    return;
  }
  const descriptor = fs.openSync(directory, "r");
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function writeOpenRecord(file: string, id: string): void {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.rmSync(temporary, { force: true });
  const descriptor = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify({ version: 1, state: "open", id })}\n`);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fs.renameSync(temporary, file);
}

/**
 * Lifts the hold for one named record. The open record is durable before any work is admitted, so
 * a crash leaves the next start either closed or already opened by this same command. A failure
 * alone does not tell which: only a record read as closed does.
 */
export function openGatewayStartHold(id: string): Result<void, { reason: string }> {
  const hold = getGatewayStartHold();
  if (!hold) {
    return resultError({ reason: "the gateway start is not held" });
  }
  if (isGatewayRestartDraining()) {
    return resultError({ reason: "gateway shutdown is committed" });
  }
  const read = readStartHold(hold.file, true);
  if (read.status !== "record") {
    return resultError({
      reason: read.status === "unusable" ? read.reason : "the record is missing",
    });
  }
  if (read.record.id !== id) {
    return resultError({ reason: "gateway start hold id does not match" });
  }
  try {
    if (read.record.state === "closed") {
      writeOpenRecord(hold.file, id);
    }
    syncDirectory(path.dirname(hold.file));
  } catch (error) {
    const code = extractErrorCode(error) ?? "unknown error";
    // Once the open record is in place, only its confirmation can fail: this process still holds,
    // but a fresh start would already find it open. Say so, or the failure reads as "still closed".
    const after = readStartHold(hold.file, true);
    return resultError({
      reason:
        after.status === "record" && after.record.state === "closed"
          ? `the open record could not be saved (${code})`
          : `the open record is not confirmed (${code}). This Gateway still holds, but its next start may be open: do not restart it or go back to an older version. Run the same command again`,
    });
  }
  releaseGatewayStartAdmission(hold);
  return ok(undefined);
}
