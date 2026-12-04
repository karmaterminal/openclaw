import path from "node:path";
import { pathToFileURL } from "node:url";
const repoRoot = process.argv[2];
const { collectRuntimeImportClosure } = await import(pathToFileURL(path.join(repoRoot, "scripts/lib/runtime-import-closure.mts")).href);
const { preparedScriptWrapperEnv } = await import(pathToFileURL(path.join(repoRoot, "test/scripts/prepared-script-wrapper.test-support.ts")).href);
const { createPreparedVitestCliFixture } = await import(pathToFileURL(path.join(repoRoot, "test/scripts/run-vitest-bounded-fixture.test-support.ts")).href);
const wrapperEntries = ["run-vitest.mts", "test-projects-serial.mts", "ci-run-node-test-shard.mts"];
const fixture = createPreparedVitestCliFixture(repoRoot, wrapperEntries, { preserveSourceModuleExports: true });
const closure = collectRuntimeImportClosure(repoRoot, wrapperEntries.map((e) => `scripts/${e}`), { includeDynamicImports: true }).filter((s: string) => /\.[cm]?ts$/u.test(s));
const sizeFor = (srcRoot: string, preparedRoot: string) => {
  const mods = closure.map((s: string) => [pathToFileURL(path.join(srcRoot, s)), pathToFileURL(path.join(preparedRoot, s.replace(/\.[cm]?ts$/u, ".js")))] as const);
  return Buffer.byteLength(preparedScriptWrapperEnv(mods, {}).NODE_OPTIONS ?? "");
};
console.log(JSON.stringify({ repoRoot, repoRootLen: repoRoot.length, fixtureRootRule: "lifetime.createTempDir(\"oc-vt-prepared-cli-\") (under the worker TMPDIR)", closureModules: closure.length,
  nodeOptionsBytes_actual: sizeFor(repoRoot, "/tmp/oc-vt-prepared-cli-AbCdEf"),
  ciRoot: "/home/runner/_work/_temp/ci-batch-work-47101179775-1-hosted-batch-005/shard-1-compact-small-31",
  nodeOptionsBytes_ciRoot: sizeFor("/home/runner/_work/_temp/ci-batch-work-47101179775-1-hosted-batch-005/shard-1-compact-small-31", "/tmp/oc-vt-prepared-cli-AbCdEf"), nodeOptionsBytes_ciRoot_preparedUnderCheckout: sizeFor("/home/runner/_work/_temp/ci-batch-work-47101179775-1-hosted-batch-005/shard-1-compact-small-31", "/home/runner/_work/_temp/ci-batch-work-47101179775-1-hosted-batch-005/shard-1-compact-small-31/.artifacts/oc-vt-prepared-cli-AbCdEf"), nodeOptionsBytes_f9Root: sizeFor("/tmp/attr-47101179775-udLW8g/long/_work/_temp/ci-batch-work-47101179775-1-hosted-batch-005/shard-1-compact-small-31-head", "/tmp/oc-vt-prepared-cli-AbCdEf"),
  MAX_ARG_STRLEN: 131072 }, null, 1));
