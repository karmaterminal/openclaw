// Memory Core keeps keyword search usable after an embeddings refusal and a restart.
import fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { readMemorySearchManagerStatus } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import type { OpenClawConfig } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import { createMemoryForgetFixture } from "./memory-forget.test-helpers.js";
import "./memory/test-runtime-mocks.js";
import { isolateMemoryManagerTestConfig } from "./memory/test-config-helpers.js";
import { resetMemoryCoreDreamingStateForTests } from "./test-helpers.js";
import { createMemorySearchTool, testing } from "./tools.js";

// Loaded after the runtime mocks above take effect.
const { closeAllMemorySearchManagers, getMemorySearchManager } = await import("./memory/index.js");

const closeServers: Array<() => Promise<void>> = [];

// A chat endpoint without an embeddings route, like a metering proxy.
async function startRefusingEndpoint() {
  const statuses: number[] = [];
  const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
    statuses.push(404);
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "no embeddings here" } }));
  });
  const port = await listenOnLoopback(server);
  closeServers.push(() => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    server.close((error) => (error ? reject(error) : resolve()));
    return promise;
  });
  return { baseUrl: `http://127.0.0.1:${port}/v1`, statuses };
}

vi.setConfig({ testTimeout: 240_000 });

let workspace = "";
let state: Awaited<ReturnType<typeof createMemoryForgetFixture>>;

function implicitConfig(baseUrl: string): OpenClawConfig {
  return isolateMemoryManagerTestConfig({
    models: {
      providers: {
        openai: { baseUrl, apiKey: "fixture-token", api: "openai-completions", models: [] },
      },
    },
    memory: { search: { model: "text-embedding-3-small", query: { minScore: 0 } } },
    agents: { defaults: { workspace }, entries: { main: {} } },
  } as OpenClawConfig);
}

// One tool call per "process": managers and agent databases close afterwards.
async function searchOnce(cfg: OpenClawConfig, query: string) {
  const tool = createMemorySearchTool({ config: cfg, agentId: "main", oneShotCliRun: true });
  if (!tool) {
    throw new Error("memory_search tool missing");
  }
  try {
    return (await tool.execute(query, { query, corpus: "memory" })).details;
  } finally {
    await closeAllMemorySearchManagers();
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
  }
}

afterAll(() => vi.resetConfig());

beforeEach(async () => {
  state = await createMemoryForgetFixture("openclaw-mem-embedding-refusal-oom-");
  workspace = state.workspaceDir;
  await fs.mkdir(path.join(workspace, "memory"));
  await fs.writeFile(path.join(workspace, "memory", "deadline.md"), "Zebra deadline is Friday.");
  testing.resetMemorySearchToolCooldowns();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(closeServers.splice(0).map((close) => close()));
  await closeAllMemorySearchManagers();
  resetMemoryCoreDreamingStateForTests();
  await state.cleanup();
});

const hit = { results: [expect.objectContaining({ path: "memory/deadline.md" })] };

it("indexes new keyword content after a recorded embeddings refusal and restart", async () => {
  const endpoint = await startRefusingEndpoint();
  const cfg = implicitConfig(endpoint.baseUrl);
  expect(await searchOnce(cfg, "Zebra deadline")).toMatchObject(hit);
  const refusedByFirstProcess = endpoint.statuses.length;

  // A fresh process must index new content without retrying the refused endpoint.
  await fs.writeFile(path.join(workspace, "memory", "later.md"), "Quokka note, newer.");

  expect(await searchOnce(cfg, "Quokka note")).toMatchObject({
    results: [expect.objectContaining({ path: "memory/later.md" })],
  });
  expect(endpoint.statuses).toHaveLength(refusedByFirstProcess);

  const status = await getMemorySearchManager({ cfg, agentId: "main", purpose: "status" });
  try {
    const custom = (await readMemorySearchManagerStatus(status.manager!)).custom;
    expect(custom?.embeddingRefusal).toContain("refused embeddings");
  } finally {
    await closeAllMemorySearchManagers();
  }
});
