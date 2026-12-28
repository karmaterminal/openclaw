import { Value } from "typebox/value";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import * as logger from "../logger.js";
import type {
  ManagedRun,
  ProcessCleanupEvidence,
  ProcessExtinctionResult,
  ReleasedProcess,
  RunExit,
  SpawnInput,
} from "../process/supervisor/types.js";
import { getSession, markBackgrounded, type ProcessSession } from "./bash-process-registry.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { runExecFixture } from "./bash-tools.exec-fixture.test-support.js";
import type { ExecCleanupDetails } from "./bash-tools.exec-result.types.js";
import { createRunExit, runtimeManagedRun } from "./bash-tools.exec-runtime.test-support.js";
import { buildExecForegroundResult } from "./bash-tools.exec-support.js";
import { createProcessTool } from "./bash-tools.process.js";
import { createAgentCleanupScope } from "./run-cleanup-timeout.js";
import type { SandboxBackendHandle } from "./sandbox/backend-handle.types.js";

const supervisorMock = vi.hoisted(() => ({ spawn: vi.fn() }));
const adoptMock = vi.hoisted(() => vi.fn());
// mock-isolation: Receipts are projected from synthetic supervisor outcomes; no process starts.
vi.mock("../process/supervisor/index.js", () => ({ getProcessSupervisor: () => supervisorMock }));
// mock-isolation: Adoption reads the host process table; these survivors are invented.
vi.mock("../process/supervisor/released-processes.js", () => ({
  adoptReleasedProcess: adoptMock,
}));

beforeEach(() => {
  resetProcessRegistryForTests();
  supervisorMock.spawn.mockReset();
  adoptMock.mockReset();
  vi.spyOn(logger, "logWarn").mockImplementation(() => {});
});
afterEach(() => {
  resetProcessRegistryForTests();
  vi.restoreAllMocks();
});

const scopeKey = "agent:main:discord:channel:cleanup-receipt";
const ownerScopeId = expect.stringMatching(/^[0-9a-f]{32}$/u);
type Evidence = ProcessCleanupEvidence | undefined;
type Extinction = () => Promise<ProcessExtinctionResult>;

function queueRun(evidence: () => Evidence, overrides: Partial<ManagedRun>) {
  supervisorMock.spawn.mockImplementationOnce(async (input: SpawnInput) => ({
    ...runtimeManagedRun(input, "output\n"),
    cleanupEvidence: evidence,
    ...overrides,
  }));
}

async function processDetails(session: ProcessSession, action: "poll" | "log" | "list" | "kill") {
  const tool = createProcessTool({ scopeKey });
  const result = await tool.execute(action, {
    action,
    ...(action === "list" ? {} : { sessionId: session.id }),
  });
  expect(Value.Check(tool.outputSchema!, result.details)).toBe(true);
  expect(JSON.stringify(result.details)).not.toContain(scopeKey);
  const details = result.details as {
    status: string;
    cleanup?: ExecCleanupDetails;
    sessions?: Array<{ sessionId: string; status: string; cleanup?: ExecCleanupDetails }>;
  };
  return action === "list"
    ? details.sessions!.find((entry) => entry.sessionId === session.id)!
    : details;
}

async function observe(params: {
  evidence?: Evidence;
  waitForExtinction?: Extinction;
  exit?: Partial<RunExit>;
  backgrounded: boolean;
  run?: Partial<ManagedRun>;
  sandbox?: SandboxBackendHandle;
}) {
  const cleanupScope = createAgentCleanupScope();
  return await cleanupScope.run(async () => {
    const exit = createDeferred<RunExit>();
    queueRun(() => params.evidence, {
      wait: () => exit.promise,
      ...(params.waitForExtinction ? { waitForExtinction: params.waitForExtinction } : {}),
      ...params.run,
    });
    const warnings: string[] = [];
    const run = await runExecFixture({
      command: "receipt-fixture",
      scopeKey,
      warnings,
      ...(params.sandbox ? { sandbox: params.sandbox } : {}),
    } as Parameters<typeof runExecFixture>[0]);
    if (params.backgrounded) {
      markBackgrounded(run.session);
    }
    exit.resolve(createRunExit(params.exit));
    const outcome = await run.promise;
    const cleanup = params.backgrounded
      ? (await processDetails(run.session, "poll")).cleanup
      : buildExecForegroundResult({ outcome, session: run.session }).details.cleanup;
    assert(cleanup);
    return { cleanup, session: run.session, outcome, warnings };
  });
}

const survivors: ReleasedProcess[] = [{ pid: 4101, command: "daemon" }, { pid: 4102 }];
const adoptFirst = (_scope: string, survivor: ReleasedProcess) =>
  survivor.pid === 4101 ? { stop: async () => ({ status: "stopped" as const }) } : undefined;

it.each<{
  name: string;
  evidence?: Evidence;
  waitForExtinction?: Extinction;
  exit?: Partial<RunExit>;
  expected: Record<string, unknown>;
}>([
  {
    name: "settled descendants",
    evidence: { backend: "linux-subreaper", settled: "descendants" },
    waitForExtinction: async () => {},
    expected: { backend: "linux-subreaper", status: "confirmed", scope: "descendants" },
  },
  {
    name: "a settled process group",
    evidence: { backend: "process-group", settled: "process-group" },
    waitForExtinction: async () => {},
    expected: { backend: "process-group", status: "confirmed", scope: "process-group" },
  },
  {
    name: "a confirmed Windows job",
    evidence: { backend: "windows-job" },
    waitForExtinction: async () => ({ status: "confirmed" }),
    expected: { backend: "windows-job", status: "confirmed", scope: "descendants" },
  },
  {
    name: "an uncertain Windows job",
    waitForExtinction: async () => ({ status: "uncertain", reason: "job-unavailable" }),
    expected: { status: "uncertain", reason: "job-unavailable" },
  },
  {
    name: "a release that found no survivor",
    evidence: { backend: "linux-subreaper" },
    waitForExtinction: async () => ({ status: "released", survivors: [] }),
    expected: { backend: "linux-subreaper", status: "released", survivors: [] },
  },
  {
    name: "a release whose survivors were not observed",
    evidence: { backend: "systemd-unit", survivorsUnknown: true },
    waitForExtinction: async () => ({ status: "released", survivors: [] }),
    expected: { backend: "systemd-unit", status: "released" },
  },
  {
    name: "a rejected cleanup after a clean exit",
    evidence: { backend: "linux-subreaper", settled: "descendants" },
    waitForExtinction: async () => {
      throw new Error("cleanup identity lost");
    },
    expected: { backend: "linux-subreaper", status: "uncertain", reason: "cleanup identity lost" },
  },
  {
    name: "a rejected cleanup after a failed run",
    evidence: { backend: "linux-subreaper" },
    waitForExtinction: async () => {
      throw new Error("cleanup identity lost");
    },
    exit: { reason: "overall-timeout", exitCode: null, timedOut: true },
    expected: {
      backend: "linux-subreaper",
      status: "uncertain",
      reason: "cleanup identity lost",
      finalizationFailed: true,
    },
  },
  {
    name: "a void wait without evidence",
    waitForExtinction: async () => {},
    expected: { status: "unavailable" },
  },
  {
    name: "a void wait from a backend that reported no settlement",
    evidence: { backend: "windows-job" },
    waitForExtinction: async () => {},
    expected: { backend: "windows-job", status: "unavailable" },
  },
  { name: "a backend without a cleanup wait", expected: { status: "unavailable" } },
])("reports $name the same way in both results", async ({ name: _name, expected, ...params }) => {
  const foreground = await observe({ ...params, backgrounded: false });
  const handedOff = await observe({ ...params, backgrounded: true });
  expect(foreground.cleanup).toEqual({ runId: foreground.session.id, ownerScopeId, ...expected });
  expect(handedOff.cleanup).toEqual({ runId: handedOff.session.id, ownerScopeId, ...expected });
  expect(handedOff.cleanup.ownerScopeId).toBe(foreground.cleanup.ownerScopeId);
  expect(JSON.stringify(foreground.cleanup)).not.toContain(scopeKey);
  expect(handedOff.session.id).not.toBe(foreground.session.id);
  for (const action of ["log", "list"] as const) {
    expect((await processDetails(handedOff.session, action)).cleanup).toEqual(handedOff.cleanup);
  }
});

it.each([false, true])(
  "names released survivors and only their adopted sessions (handed off: %s)",
  async (backgrounded) => {
    adoptMock.mockImplementation(adoptFirst);
    const { cleanup, outcome, warnings } = await observe({
      evidence: { backend: "linux-subreaper" },
      waitForExtinction: async () => ({ status: "released", survivors }),
      run: { releasesOnRootExit: true },
      backgrounded,
    });
    assert(cleanup.status === "released" && cleanup.survivors);
    const adopted = cleanup.survivors[0]?.sessionId;
    expect(adopted).toEqual(expect.any(String));
    expect(cleanup.survivors).toEqual([
      { pid: 4101, command: "daemon", sessionId: adopted },
      { pid: 4102 },
    ]);
    const note = `Still running: pid 4101 (daemon) as session ${adopted}. process kill <session> stops one; their later output is discarded.`;
    expect(backgrounded ? outcome.aggregated : warnings.join("\n")).toContain(note);
  },
);

it("shows pending cleanup after the root exits and before cleanup settles", async () => {
  const exit = createDeferred<RunExit>();
  const settled = createDeferred();
  const waiting = createDeferred();
  let evidence: ProcessCleanupEvidence = { backend: "linux-subreaper" };
  queueRun(() => evidence, {
    wait: () => exit.promise,
    waitForExtinction: async () => {
      waiting.resolve();
      await settled.promise;
    },
  });
  const run = await runExecFixture({ command: "receipt-fixture", scopeKey });
  markBackgrounded(run.session);
  expect(await processDetails(run.session, "poll")).not.toHaveProperty("cleanup");
  exit.resolve(createRunExit());
  await waiting.promise;
  const pending = {
    runId: run.session.id,
    ownerScopeId,
    backend: "linux-subreaper",
    status: "pending",
  };
  for (const action of ["poll", "log", "list"] as const) {
    expect(await processDetails(run.session, action)).toMatchObject({
      status: "running",
      cleanup: pending,
    });
  }
  evidence = { backend: "linux-subreaper", settled: "descendants" };
  expect((await processDetails(run.session, "poll")).cleanup).toEqual(pending);
  expect(await processDetails(run.session, "kill")).toEqual({
    status: "failed",
    error: `Session ${run.session.id} is finalizing.`,
    cleanup: pending,
  });
  settled.resolve();
  await run.promise;
  expect((await processDetails(run.session, "poll")).cleanup).toEqual({
    ...pending,
    status: "confirmed",
    scope: "descendants",
  });
});

it("does not lend a sandbox run the host cleanup evidence", async () => {
  const { cleanup, session } = await observe({
    evidence: { backend: "linux-subreaper", settled: "descendants" },
    waitForExtinction: async () => {},
    backgrounded: false,
    sandbox: {
      containerWorkdir: "/workspace",
      buildExecSpec: async () => ({
        argv: ["sandbox-fixture"],
        env: {},
        stdinMode: "pipe-closed",
      }),
    } as unknown as SandboxBackendHandle,
  });
  expect(cleanup).toEqual({ runId: session.id, ownerScopeId, status: "unavailable" });
});

it("gives different owner scopes different references", async () => {
  const references = new Set<string | undefined>();
  for (const scope of ["scope-one", "scope-two"]) {
    queueRun(() => undefined, {});
    const run = await runExecFixture({ command: "receipt-fixture", scopeKey: scope });
    await run.promise;
    references.add(run.session.cleanupReceipt?.ownerScopeId);
  }
  expect(references.size).toBe(2);
  expect(references.has(undefined)).toBe(false);
});

it("follows an adopted survivor through an unconfirmed stop, a second kill and its end", async () => {
  let onExit: (() => void) | undefined;
  adoptMock.mockImplementation((_scope: string, _survivor: ReleasedProcess, ended: () => void) => {
    onExit = ended;
    return { stop: async () => ({ status: "uncertain" as const, reason: "still alive" }) };
  });
  const parent = await observe({
    evidence: { backend: "linux-subreaper" },
    waitForExtinction: async () => ({ status: "released", survivors: [survivors[0]!] }),
    run: { releasesOnRootExit: true },
    backgrounded: false,
  });
  assert(parent.cleanup.status === "released");
  const sessionId = parent.cleanup.survivors?.[0]?.sessionId;
  assert(sessionId && onExit);
  const survivor = getSession(sessionId);
  assert(survivor);
  const requested = {
    status: "completed",
    cancellationRequested: true,
    terminationConfirmed: false,
  };
  const first = await processDetails(survivor, "kill");
  expect(first).toMatchObject(requested);
  expect(first).not.toHaveProperty("cleanup");
  const uncertain = {
    runId: sessionId,
    ownerScopeId: parent.cleanup.ownerScopeId,
    status: "uncertain",
    reason: "still alive",
  };
  await vi.waitFor(async () =>
    expect((await processDetails(survivor, "log")).cleanup).toEqual(uncertain),
  );
  expect(await processDetails(survivor, "kill")).toMatchObject({
    ...requested,
    cleanup: uncertain,
  });
  onExit();
  expect((await processDetails(survivor, "poll")).cleanup).toEqual({
    runId: sessionId,
    ownerScopeId: parent.cleanup.ownerScopeId,
    status: "unavailable",
  });
});
