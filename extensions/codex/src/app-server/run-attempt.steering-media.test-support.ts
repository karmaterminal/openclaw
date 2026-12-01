import fs from "node:fs/promises";
import path from "node:path";
import {
  type queueAgentHarnessMessage,
  resolveActiveEmbeddedRunSessionId,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { getMediaDir } from "openclaw/plugin-sdk/media-runtime";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import {
  appendSessionTranscriptMessageByIdentity,
  readVisibleSessionTranscriptMessageEntries,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { createSolidPngBuffer } from "openclaw/plugin-sdk/test-fixtures";
import { expect, vi } from "vitest";
import type { CodexUserInput } from "./protocol.js";
import {
  createParams,
  type createStartedThreadHarness,
  runCodexAppServerAttempt,
  tempDir,
} from "./run-attempt-test-harness.js";

// Active-run steering fixtures shared by the Codex steering media suites.
export type QueueOptions = NonNullable<Parameters<typeof queueAgentHarnessMessage>[2]>;
type Recorder = NonNullable<QueueOptions["userTurnTranscriptRecorder"]>;
export type UserMessage = NonNullable<Recorder["message"]>;
type Scenario = "offloaded" | "mixed" | "resolved";
export type SteerRequest = {
  threadId: string;
  expectedTurnId: string;
  clientUserMessageId: string;
  input: CodexUserInput[];
};

/** Fixture paths the suites remove after each test. */
export const managedFixtures: string[] = [];

export async function createMediaFixture(scenario: Scenario, managed = false) {
  const root = await fs.realpath(tempDir);
  const params = createParams(path.join(root, "session.jsonl"), path.join(root, "workspace"));
  params.modelId = "gpt-5.6-luna";
  params.model = {
    ...params.model,
    id: params.modelId,
    name: params.modelId,
    input: ["text", "image"],
  };
  await fs.mkdir(params.workspaceDir, { recursive: true });
  let mediaDir = params.workspaceDir;
  if (managed) {
    const inbound = path.join(getMediaDir(), "inbound");
    await fs.mkdir(inbound, { recursive: true });
    mediaDir = await fs.mkdtemp(path.join(inbound, "steering-"));
    managedFixtures.push(mediaDir);
  }
  const blueBytes = createSolidPngBuffer(1, 1, { r: 0, g: 0, b: 255 });
  const greenBytes = createSolidPngBuffer(1, 1, { r: 0, g: 255, b: 0 });
  const redBytes = createSolidPngBuffer(1, 1, { r: 255, g: 0, b: 0 });
  const blue = { path: path.join(mediaDir, "blue.png"), contentType: "image/png" };
  const green = { path: path.join(mediaDir, "green.png"), contentType: "image/png" };
  const document = {
    path: path.join(mediaDir, "document.png"),
    kind: "document" as const,
  };
  const described = {
    path: path.join(mediaDir, "described.png"),
    contentType: "image/png",
  };
  await Promise.all([
    fs.writeFile(blue.path, blueBytes),
    fs.writeFile(green.path, greenBytes),
    fs.writeFile(document.path, redBytes),
    fs.writeFile(described.path, redBytes),
  ]);
  const inline = {
    type: "image" as const,
    data: redBytes.toString("base64"),
    mimeType: "image/png",
  };
  const mixed = scenario !== "offloaded";
  const canonical = scenario === "resolved";
  const media: NonNullable<QueueOptions["media"]> = canonical
    ? [document, described, blue, { kind: "image" }, green]
    : mixed
      ? [blue, { kind: "image" }, green]
      : [blue, green];
  const message: UserMessage & { content: string } = {
    role: "user",
    content: "compare these attachments",
    timestamp: 1_750_000_000_000,
    __openclaw: {
      media,
      ...(canonical
        ? {
            mediaImageLayout: {
              slots: [
                { kind: "offloaded", factIndex: 2 },
                { kind: "inline", factIndex: 3 },
                { kind: "offloaded", factIndex: 4 },
              ],
              suppressedFactIndexes: [1],
            },
          }
        : {}),
    },
  };
  const target = {
    agentId: "main",
    sessionId: params.sessionId,
    sessionKey: params.sessionKey!,
    storePath: path.join(root, "sessions.sqlite"),
  };
  params.sessionTarget = target;
  await upsertSessionEntry({
    ...target,
    entry: { sessionId: params.sessionId, sessionFile: params.sessionFile, updatedAt: Date.now() },
  });
  let persisted = false;
  const recorder = {
    message:
      scenario === "resolved"
        ? { ...message, __openclaw: { media: [green, { kind: "image" }, blue] } }
        : message,
    resolveMessage: vi.fn(async (): Promise<UserMessage> => message),
    getAdmissionReceipt: () => undefined,
    markRuntimePersistencePending: vi.fn(),
    markRuntimePersisted: vi.fn(),
    markBlocked: vi.fn(),
    hasPersisted: () => persisted,
    isBlocked: () => false,
    hasRuntimePersistencePending: () => false,
    waitForRuntimePersistence: async () => {},
    persistApproved: vi.fn(async () => {
      if (!persisted) {
        const result = await appendSessionTranscriptMessageByIdentity({
          ...target,
          message,
          cwd: params.workspaceDir,
        });
        persisted = Boolean(result);
      }
      return undefined;
    }),
    persistBlocked: vi.fn(async () => undefined),
    persistFallback: vi.fn(async () => undefined),
  } satisfies Recorder;
  const options: QueueOptions = {
    debounceMs: 0,
    isInboundUserMessage: true,
    get toolAuthorityFingerprint() {
      return params.toolAuthorityFingerprint;
    },
    waitForTranscriptCommit: true,
    images: mixed ? [inline] : [],
    // Deliberately disagree with the recorder's canonical facts and layout.
    media: canonical ? [green, { kind: "image" }, blue] : media,
    imageOrder: canonical
      ? ["inline", "offloaded", "offloaded"]
      : mixed
        ? ["offloaded", "inline", "offloaded"]
        : ["offloaded", "offloaded"],
    ...(canonical ? { userTurnTranscriptRecorder: recorder } : {}),
  };
  const expectedImages = [
    { type: "image", url: `data:image/png;base64,${blueBytes.toString("base64")}` },
    ...(mixed ? [{ type: "image", url: `data:image/png;base64,${inline.data}` }] : []),
    { type: "image", url: `data:image/png;base64,${greenBytes.toString("base64")}` },
  ];
  const readSteeredMessages = async () =>
    (await readVisibleSessionTranscriptMessageEntries(target))
      .map((entry) => entry.message)
      .filter((entry) => entry.role === "user" && entry.timestamp === message.timestamp);
  return {
    params,
    options,
    message,
    recorder,
    canonicalMedia: media,
    expectedImages,
    readSteeredMessages,
  };
}

export type MediaFixture = Awaited<ReturnType<typeof createMediaFixture>>;
export type StartedHarness = ReturnType<typeof createStartedThreadHarness>;

export async function withActiveMediaTurn(
  fixture: MediaFixture,
  harness: StartedHarness,
  exercise: (controller: AbortController) => Promise<void>,
  options?: Parameters<typeof runCodexAppServerAttempt>[1],
) {
  // Drive media/closure ordering without charging filesystem setup to the run budget.
  // The turn-context handoff adds another native request before steering becomes active.
  fixture.params.timeoutMs = 60_000;
  vi.useFakeTimers();
  const controller = new AbortController();
  const started = createDeferred<void>();
  const onAgentEvent = fixture.params.onAgentEvent;
  fixture.params.abortSignal = controller.signal;
  fixture.params.onAgentEvent = (event) => {
    if (event.stream === "lifecycle" && event.data.phase === "start") {
      started.resolve();
    }
    return onAgentEvent?.(event);
  };
  const run = runCodexAppServerAttempt(fixture.params, options);
  try {
    // Polling waitFor advances fake time while cold runtime preparation is still loading.
    await started.promise;
    await run.waitForTurnAccepted();
    expect(harness.requests.some((entry) => entry.method === "turn/start")).toBe(true);
    expect(resolveActiveEmbeddedRunSessionId(fixture.params.sessionKey!)).toBe(
      fixture.params.sessionId,
    );
    await exercise(controller);
  } finally {
    // Assertions may fail while a steer awaits consumption; always retire its owner.
    controller.abort();
    await run;
  }
}
