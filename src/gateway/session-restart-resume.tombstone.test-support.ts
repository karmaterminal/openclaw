// Frond (karmaterminal): fork assertions for session-restart-resume.test.ts, kept here so that
// upstream file stays under its line cap.
import { expect } from "vitest";
import type { OpenClawAgentDatabase } from "../state/openclaw-agent-db-contract.js";

/** A retired restart tombstone stays on its row: startup never resumes or clears it (b5141eb8f3). */
export function expectRetainedRestartTombstone(
  database: OpenClawAgentDatabase,
  name: string,
  tombstone: Record<string, unknown>,
): void {
  const retired = database.db
    .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
    .get(`agent:main:${name}`);
  expect(JSON.parse(String(retired?.entry_json)).mainRestartRecovery).toMatchObject({
    cycleId: name,
    tombstone,
  });
}
