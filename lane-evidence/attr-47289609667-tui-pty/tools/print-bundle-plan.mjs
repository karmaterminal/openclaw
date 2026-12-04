import { resolve } from "node:path";
// Prints the compact bundle plan rows for the shard named in argv[2], the way the
// Mode-B matrix builder (openclaw-bootstrap 844e500c tools/openclaw-local-ci-build-matrix.mjs)
// asks the target's own planner: OPENCLAW_CI_TEST_RUNTIME_POLICY=node, compactPlanRequest().
import { pathToFileURL } from "node:url";
process.env.OPENCLAW_CI_TEST_RUNTIME_POLICY = "node";
const root = process.cwd();
const planner = await import(
  pathToFileURL(resolve(root, "scripts/lib/ci-node-test-plan.mts")).href
);
const changed = await import(
  pathToFileURL(resolve(root, "scripts/lib/ci-changed-node-test-plan.mts")).href
);
const workerE2e =
  typeof changed.createNodeWorkerE2eTestShards === "function"
    ? changed.createNodeWorkerE2eTestShards()
    : [];
const request = {
  includeProofTests: true,
  includeReleaseOnlyPluginShards: false,
  includeReleaseOnlyToolingShards: true,
  includeReleaseOnlyRuntimeTests: true,
  includePrExemptRuntimeTests: true,
  compact: true,
  compactMode: "pull-request",
  mainValidation: true,
  compactNodeJobCap: 130 - workerE2e.length,
  runnerBackend: "github",
};
const bundles = planner.createNodeTestShardBundles(request);
const want = process.argv[2];
const hit = bundles.filter((b) => b.shardName === want);
console.log(
  JSON.stringify(
    { workerE2eRows: workerE2e.length, bundleCount: bundles.length, request, matches: hit },
    null,
    2,
  ),
);
