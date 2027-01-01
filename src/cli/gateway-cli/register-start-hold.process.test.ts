import fs from "node:fs";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  createSourceRuntime,
  runIsolatedModuleScript,
} from "../../commands/doctor-config-preflight.process.test-support.js";
import { listDirectoryTreeStrictSync } from "../../infra/directory-walk.js";

const tempDirs = useAutoCleanupTempDirTracker(afterAll);
const runtimeParent = fs.realpathSync(tempDirs.make("start-hold-runtime-"));

function tree(root: string) {
  return listDirectoryTreeStrictSync(root).map(({ dirent }) => {
    const file = path.join(dirent.parentPath, dirent.name);
    return [file, dirent.isFile() ? fs.readFileSync(file, "utf8") : ""];
  });
}

it("answers from the record with a broken config, and writes nothing", async () => {
  const runtimeRoot = createSourceRuntime(runtimeParent);
  const root = fs.realpathSync(tempDirs.make("start-hold-cli-"));
  const state = path.join(root, "state");
  const temporary = path.join(root, "tmp");
  fs.mkdirSync(state, { mode: 0o700 });
  fs.mkdirSync(temporary, { mode: 0o700 });
  const record = path.join(state, "gateway-start-hold.json");
  fs.writeFileSync(path.join(state, "openclaw.json"), '{"database":{"engine":"postgres"}, broken');
  fs.writeFileSync(record, JSON.stringify({ version: 1, state: "closed", id: "update-1" }));
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    USERPROFILE: root,
    TMPDIR: temporary,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_HIDE_BANNER: "1",
    NO_COLOR: "1",
  };
  const run = (args: string[]) =>
    runIsolatedModuleScript(
      env,
      `
      const { runCli } = await import("./src/cli/run-main.ts");
      const { ExitError } = await import("./src/runtime.ts");
      process.argv = [process.execPath, "openclaw", "gateway", "start-hold", ...${JSON.stringify(args)}];
      process.exitCode = 0;
      try {
        await runCli(process.argv);
      } catch (error) {
        if (!(error instanceof ExitError)) throw error;
        process.exitCode = error.code;
      }
      process.stdout.write("__RC__" + process.exitCode + "\\n");
      process.exitCode = 0;
    `,
      { runtimeRoot, timeoutMs: 60_000 },
    );
  const before = tree(state);

  const text = await run(["--expect-id", "update-1"]);
  expect(text.stdout).toContain(`Record: ${record} (default place)`);
  expect(text.stdout).toContain("State: closed");
  expect(text.stdout).toContain("__RC__0");

  const json = await run(["--expect-id", "update-2", "--json"]);
  expect(JSON.parse(json.stdout.split("__RC__")[0]!)).toMatchObject({
    ok: false,
    path: record,
    state: "closed",
    id: "update-1",
    expectedId: "update-2",
  });
  expect(json.stdout).toContain("__RC__1");

  expect(tree(state)).toEqual(before);
});
