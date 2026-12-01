import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { queueAgentHarnessMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { resolveAgentWorkspaceDir } from "openclaw/plugin-sdk/agent-runtime";
import { getMediaDir } from "openclaw/plugin-sdk/media-runtime";
import { createSolidPngBuffer } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as codexRequirements from "./config-requirements.js";
import {
  bindProductionHarnessHostCapabilitiesForTest,
  createStartedThreadHarness,
  fastWait,
  type runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
} from "./run-attempt-test-harness.js";
import {
  createMediaFixture,
  managedFixtures,
  type MediaFixture,
  type SteerRequest,
  withActiveMediaTurn,
} from "./run-attempt.steering-media.test-support.js";

setupRunAttemptTestHooks();
vi.unmock("node:child_process");
afterEach(async () => {
  await Promise.all(
    managedFixtures.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

type WorktreeSource =
  | "canonical"
  | "canonical-prompt"
  | "own"
  | "sibling"
  | "parent"
  | "root"
  | "../";

/**
 * Steers a session running in a managed worktree, with its attachment where the gateway puts it:
 * chat.send stages a steer's files in the agent workspace (`resolveAgentWorkspaceDir`), while the
 * turn's own staging uses the session workspace. Returns what reached the native steer.
 */
async function steerFromWorktree(
  source: WorktreeSource,
  {
    attempt = {},
    run,
    codexSandbox = false,
    requirementsToml,
  }: {
    attempt?: Partial<MediaFixture["params"]>;
    run?: Parameters<typeof runCodexAppServerAttempt>[1];
    /** A bridgeless sandbox Codex holds that the host did not capture (Codex resolves its own). */
    codexSandbox?: boolean;
    requirementsToml?: string;
  } = {},
) {
  const fixture = await createMediaFixture("offloaded");
  Object.assign(fixture.params, attempt);
  const stateDir = path.dirname(getMediaDir());
  const worktreesRoot = path.join(stateDir, "worktrees");
  const worktreesParent = path.join(worktreesRoot, "repo");
  await fs.mkdir(worktreesParent, { recursive: true });
  const worktree = await fs.mkdtemp(path.join(worktreesParent, "session-a-"));
  const sibling = await fs.mkdtemp(path.join(worktreesParent, "session-b-"));
  managedFixtures.push(worktree, sibling);
  const canonical = resolveAgentWorkspaceDir(fixture.params.config ?? {}, "main");
  fixture.params.workspaceDir = worktree;
  const bytes = createSolidPngBuffer(1, 1, { r: 0, g: 0, b: 255 });
  const image = { type: "image", url: `data:image/png;base64,${bytes.toString("base64")}` };
  // Staged inputs land as stageSandboxMedia publishes them; loose files sit beside worktrees.
  const dir = {
    canonical,
    "canonical-prompt": canonical,
    own: worktree,
    sibling,
    "../": sibling,
    parent: worktreesParent,
    root: worktreesRoot,
  }[source];
  const staged = source !== "parent" && source !== "root";
  const imageDir = staged
    ? path.join(dir, "media", "inbound", `openclaw-staged-${randomUUID()}`)
    : dir;
  await fs.mkdir(imageDir, { recursive: true });
  const imagePath = path.join(imageDir, `steer-${randomUUID()}.png`);
  await fs.writeFile(imagePath, bytes);
  managedFixtures.push(staged ? imageDir : imagePath);
  const factPath = source === "../" ? path.relative(worktree, imagePath) : imagePath;
  const media =
    source === "canonical-prompt"
      ? []
      : [
          {
            path: factPath,
            contentType: "image/png",
            // The staging workspace is recorded on the fact; a `../` ref resolves from the session.
            workspaceDir: staged && source !== "../" ? dir : worktree,
            ...(staged ? { staged: true } : {}),
          },
        ];
  fixture.options.media = media;
  fixture.options.imageOrder = media.map(() => "offloaded" as const);
  fixture.message["__openclaw"] = { media };
  fixture.recorder.message = fixture.message;
  fixture.options.userTurnTranscriptRecorder = fixture.recorder;
  const text = source === "canonical-prompt" ? `compare with ${imagePath}` : "inspect this";
  const closeHost = await bindProductionHarnessHostCapabilitiesForTest(fixture.params);
  if (codexSandbox) {
    fixture.params.sandbox = {
      enabled: true,
      backendId: "docker",
      sessionKey: fixture.params.sessionKey!,
      workspaceDir: worktree,
      agentWorkspaceDir: worktree,
      workspaceAccess: "rw",
      runtimeId: "fixture",
      runtimeLabel: "fixture",
      containerName: "fixture",
      containerWorkdir: "/workspace",
      docker: { image: "fixture", containerPrefix: "fixture", workdir: "/workspace" },
      tools: { allow: [], deny: [] },
      browserAllowHostControl: false,
    } as unknown as NonNullable<MediaFixture["params"]["sandbox"]>;
  }
  if (requirementsToml) {
    // Managed requirements (normally /etc/codex/requirements.toml); the hooks reset this spy.
    vi.spyOn(codexRequirements, "readCodexRequirementsToml").mockReturnValue(requirementsToml);
  }
  const harness = createStartedThreadHarness();
  const outcome = { accepted: false, delivered: false };
  try {
    await withActiveMediaTurn(
      fixture,
      harness,
      async () => {
        const accepted = vi.fn();
        expect(
          queueAgentHarnessMessage(fixture.params.sessionId, text, {
            ...fixture.options,
            onQueueAccepted: accepted,
          }),
        ).toBe(true);
        await vi.waitFor(() => expect(accepted).toHaveBeenCalledOnce(), fastWait);
        const steer = harness.requests.find((entry) => entry.method === "turn/steer")?.params as
          | SteerRequest
          | undefined;
        outcome.accepted = accepted.mock.calls[0]?.[0] === true;
        outcome.delivered = steer?.input.some((item) => isDeepStrictEqual(item, image)) ?? false;
      },
      run,
    );
  } finally {
    closeHost();
  }
  return outcome;
}

describe("Codex steering media for a session running in a worktree", () => {
  const loaded = { accepted: true, delivered: true };
  const refused = { accepted: false, delivered: false };
  const fullAccessAppServer = {
    pluginConfig: { appServer: { approvalPolicy: "never", sandbox: "danger-full-access" } },
  } as const;

  it("delivers a steer attachment chat.send staged in the agent workspace", async () => {
    expect(await steerFromWorktree("canonical")).toEqual(loaded);
  });

  it("delivers an agent-workspace image the steer names by path", async () => {
    expect(await steerFromWorktree("canonical-prompt")).toEqual(loaded);
  });

  it("delivers it under Full permission with a full-access app-server", async () => {
    const attempt = { permissionMode: "full" } as const;
    expect(await steerFromWorktree("canonical", { attempt, run: fullAccessAppServer })).toEqual(
      loaded,
    );
  });

  it("delivers it from a configured agent workspace", async () => {
    const workspace = path.join(path.dirname(getMediaDir()), `configured-${randomUUID()}`);
    managedFixtures.push(workspace);
    const config = {
      tools: { web: { search: { enabled: false } } },
      agents: { defaults: { workspace } },
    };
    expect(await steerFromWorktree("canonical", { attempt: { config } })).toEqual(loaded);
  });

  it.each([
    ["canonical", refused],
    ["own", loaded],
  ] as const)("keeps a sandbox Codex placed on its session roots: %s", async (source, expected) => {
    expect(await steerFromWorktree(source, { codexSandbox: true })).toEqual(expected);
  });

  it.each([
    ["sibling", refused],
    ["parent", refused],
    ["root", refused],
    ["../", refused],
    ["own", loaded],
  ] as const)("with Full access, a %s image: %o", async (source, expected) => {
    expect(await steerFromWorktree(source)).toEqual(expected);
  });

  it.each(
    (
      [
        ["guarded permission", { attempt: { permissionMode: "guarded" } }],
        ["workspace permission", { attempt: { permissionMode: "workspace" } }],
        ["read-only permission", { attempt: { permissionMode: "read-only" } }],
        // Codex clamps the requested Full mode to managed requirements before steering starts.
        [
          "Full permission under managed requirements",
          {
            attempt: { permissionMode: "full" },
            requirementsToml: 'allowed_sandbox_modes = ["read-only", "workspace-write"]\n',
          },
        ],
        [
          "tools.fs.workspaceOnly",
          { attempt: { config: { tools: { fs: { workspaceOnly: true } } } } },
        ],
      ] as const
    ).flatMap(([label, options]) => [
      [label, "canonical", options, refused] as const,
      [label, "own", options, loaded] as const,
    ]),
  )("keeps %s on the session's own workspace: %s", async (_label, source, options, expected) => {
    expect(await steerFromWorktree(source, options)).toEqual(expected);
  });
});
