import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getAgentScopedMediaLocalRoots } from "../../media/local-roots.js";
import { getMediaDir } from "../../media/store.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import { prepareParticipationTestRun } from "../participation-ceiling.test-support.js";
import { bindHarnessMedia } from "./host-media.js";

const stateDir = path.dirname(getMediaDir());
const canonical = path.join(stateDir, "workspace");
const worktreesRoot = path.join(stateDir, "worktrees");
const worktreesParent = path.join(worktreesRoot, "repo");
const worktree = path.join(worktreesParent, "session-a");

function rootsFor(attempt: Partial<EmbeddedRunAttemptParams>, config?: OpenClawConfig) {
  const media = bindHarnessMedia({
    attempt: { agentId: "main", workspaceDir: worktree, ...attempt },
    config,
    assertActive: () => {},
    signal: new AbortController().signal,
  });
  return media.capabilities.resolveMediaLocalRoots?.({ agentId: "main", workspaceDir: worktree });
}

function admits(roots: readonly string[] | undefined, target: string) {
  return roots?.some((root) => target === root || target.startsWith(`${root}${path.sep}`));
}

const sessionRoots = () => getAgentScopedMediaLocalRoots({}, "main", worktree);

describe("host media roots for a session running in a worktree", () => {
  it.each([
    ["unset permission", {}],
    ["Full permission", { permissionMode: "full" }],
  ] as const)("widens %s to the agent workspace and its own worktree", (_label, attempt) => {
    const roots = rootsFor(attempt);
    expect(admits(roots, path.join(canonical, "media", "a.png"))).toBe(true);
    expect(admits(roots, path.join(worktree, "media", "a.png"))).toBe(true);
    for (const foreign of [
      path.join(worktreesParent, "session-b"),
      worktreesParent,
      worktreesRoot,
    ]) {
      expect(admits(roots, path.join(foreign, "a.png"))).toBe(false);
    }
  });

  it.each([
    ["guarded permission", { permissionMode: "guarded" }, undefined],
    ["workspace permission", { permissionMode: "workspace" }, undefined],
    ["read-only permission", { permissionMode: "read-only" }, undefined],
    ["requireWorkspaceOnly", { requireWorkspaceOnly: true }, undefined],
    ["a sandbox", { sandbox: { enabled: true } }, undefined],
    ["tools.fs.workspaceOnly", {}, { tools: { fs: { workspaceOnly: true } } }],
  ] as const)("keeps %s on the session-scoped roots", (_label, attempt, config) => {
    const roots = rootsFor(attempt as Partial<EmbeddedRunAttemptParams>, config);
    expect(roots).toEqual(sessionRoots());
    expect(admits(roots, path.join(canonical, "a.png"))).toBe(false);
  });

  it.each(["guarded", "full"] as const)(
    "keeps a %s participation ceiling on the session-scoped roots",
    async (permission) => {
      // Control: the same admitted operator path without a ceiling widens.
      const operator = createTestOperatorAuthority({ profileId: "guest", scopes: [] });
      const open = prepareSystemAgentRunAdmission({}, "media", "main", "test", undefined, operator);
      onTestFinished(open.close);
      const uncapped = await open.admit("plugin-harness", "fixture");
      expect(admits(rootsFor({ admittedRunContext: uncapped }), canonical)).toBe(true);
      const capped = await prepareParticipationTestRun({
        kind: "send",
        profileId: "guest",
        sessionKey: "agent:main:guest",
        permission,
      }).preparedRunAdmission.admit("plugin-harness", "fixture");
      expect(rootsFor({ admittedRunContext: capped })).toEqual(sessionRoots());
    },
  );
});
