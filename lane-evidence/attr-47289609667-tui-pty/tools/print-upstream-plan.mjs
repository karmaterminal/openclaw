import { resolve } from "node:path";
// Upstream main-validation request (compact-plan.mjs UPSTREAM_MAIN_VALIDATION), to find which
// upstream bundle name carries core-runtime-tui-pty.
import { pathToFileURL } from "node:url";
const root = process.cwd();
const planner = await import(
  pathToFileURL(resolve(root, "scripts/lib/ci-node-test-plan.mts")).href
);
const changed = await import(
  pathToFileURL(resolve(root, "scripts/lib/ci-changed-node-test-plan.mts")).href
);
const workerE2e = changed.createNodeWorkerE2eTestShards?.() ?? [];
const request = {
  includeProofTests: true,
  includeReleaseOnlyPluginShards: false,
  includeReleaseOnlyToolingShards: true,
  includeReleaseOnlyRuntimeTests: false,
  includePrExemptRuntimeTests: true,
  compact: true,
  compactMode: "pull-request",
  mainValidation: true,
  compactNodeJobCap: 77 - workerE2e.length,
  runnerBackend: process.argv[2] ?? "blacksmith",
};
const bundles = planner.createNodeTestShardBundles(request);
const hit = bundles.filter((b) => b.groups.some((g) => g.shard_name === "core-runtime-tui-pty"));
console.log(
  JSON.stringify(
    {
      bundleCount: bundles.length,
      request,
      hits: hit.map((b) => ({
        shardName: b.shardName,
        checkName: b.checkName,
        runner: b.runner,
        groups: b.groups.map((g) => g.shard_name),
      })),
    },
    null,
    2,
  ),
);
