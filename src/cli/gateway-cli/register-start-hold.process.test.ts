import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  createBuiltRuntime,
  createSourceRuntime,
  ISOLATED_RUNTIME_NODE_ARGS,
  runIsolatedModuleScript,
} from "../../commands/doctor-config-preflight.process.test-support.js";
import { listDirectoryTreeStrictSync } from "../../infra/directory-walk.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { resolveTestNodeExecPath } from "../../test-utils/node-process.js";
import { getFreePort } from "../../test-utils/ports.js";
import { cliRecoveryEntrypoints } from "../cli-entrypoint.test-support.js";
import { getCliProcessTestTimeout, runCliProcessChild } from "../cli-process-child.test-helpers.js";

const CHILD_TIMEOUT_MS = 60_000;
const tempDirs = useAutoCleanupTempDirTracker(afterAll);
const entry = fileURLToPath(resolveRuntimeWorkerUrl(cliRecoveryEntrypoints.cli));
const source = /\.[cm]?ts$/u.test(entry);
const runtimeParent = fs.realpathSync(tempDirs.make("start-hold-runtime-"));
// Modules run from source, without the built plugins beside them.
const sourceRuntimeRoot = createSourceRuntime(fs.realpathSync(tempDirs.make("start-hold-source-")));
const runtimeRoot = source
  ? createSourceRuntime(runtimeParent)
  : createBuiltRuntime(runtimeParent, path.dirname(entry));

function createHome(config: string) {
  const home = fs.realpathSync(tempDirs.make("start-hold-home-"));
  const state = path.join(home, ".openclaw");
  const temporary = path.join(home, "tmp");
  fs.mkdirSync(state, { mode: 0o700 });
  fs.mkdirSync(temporary, { mode: 0o700 });
  fs.writeFileSync(path.join(state, "openclaw.json"), config.replaceAll("$HOME", home));
  const write = (name: string, id: string) => {
    const file = path.join(home, name);
    fs.writeFileSync(file, JSON.stringify({ version: 1, state: "closed", id }));
    return file;
  };
  return {
    home,
    state,
    write,
    record: write(".openclaw/gateway-start-hold.json", "default"),
    env: {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: temporary,
      TEMP: temporary,
      TMP: temporary,
      NO_COLOR: "1",
      TSX_DISABLE_CACHE: "1",
    } satisfies NodeJS.ProcessEnv,
  };
}

function snapshot(root: string) {
  return Object.fromEntries(
    listDirectoryTreeStrictSync(root).map(({ dirent }) => {
      const file = path.join(dirent.parentPath, dirent.name);
      const { ino, mode, mtimeMs } = fs.lstatSync(file);
      const text = dirent.isFile() ? fs.readFileSync(file, "utf8") : "";
      return [path.relative(root, file), { ino, mode, mtimeMs, text }];
    }),
  );
}

// The installed command: openclaw.mjs in front of the built entry.
function startHold(env: NodeJS.ProcessEnv, args: string[]) {
  return runCliProcessChild({
    nodeExecutable: resolveTestNodeExecPath(),
    nodeArgs: [
      ...ISOLATED_RUNTIME_NODE_ARGS,
      ...(source ? ["--import", "tsx"] : []),
      path.join(runtimeRoot, source ? "src/entry.ts" : "openclaw.mjs"),
      "gateway",
      "start-hold",
      ...args,
    ],
    nodeArgsPolicy: "caller",
    cwd: runtimeRoot,
    env,
    timeoutMs: CHILD_TIMEOUT_MS,
  });
}

describe("installed gateway start-hold", () => {
  it.each([
    {
      name: "a log file outside the state directory",
      config: JSON.stringify({ logging: { level: "trace", file: "$HOME/logs/gateway.log" } }),
    },
    { name: "a broken config", config: '{"database":{"engine":"postgres"}, broken' },
  ])(
    "writes nothing with conflicting .env files and $name",
    async ({ config }) => {
      const { home, state, record, write, env } = createHome(config);
      const explicit = write("explicit.json", "default");
      const other = write("other.json", "default");
      const gatewayEnv = path.join(home, ".config", "openclaw", "gateway.env");
      fs.mkdirSync(path.dirname(gatewayEnv), { recursive: true });
      fs.writeFileSync(
        path.join(state, ".env"),
        `START_HOLD_CONFLICT=state\nOPENCLAW_START_HOLD_FILE=${other}\n`,
      );
      fs.writeFileSync(gatewayEnv, "START_HOLD_CONFLICT=gateway\n");
      const before = snapshot(home);

      const json = await startHold(env, ["--expect-id", "default", "--json"]);
      expect(snapshot(home)).toEqual(before);
      expect(json, json.stderr).toMatchObject({ code: 0, signal: null });
      expect(JSON.parse(json.stdout)).toMatchObject({
        ok: true,
        path: record,
        pathFromEnv: false,
        id: "default",
      });

      // The same ID everywhere: only the path tells the records apart.
      const named = await startHold({ ...env, OPENCLAW_START_HOLD_FILE: explicit }, [
        "--expect-id",
        "default",
        "--json",
      ]);
      expect(snapshot(home)).toEqual(before);
      expect(named, named.stderr).toMatchObject({ code: 0, signal: null });
      expect(JSON.parse(named.stdout)).toMatchObject({
        ok: true,
        path: explicit,
        pathFromEnv: true,
        id: "default",
      });

      const text = await startHold(env, ["--expect-id", "other"]);
      expect(snapshot(home)).toEqual(before);
      expect(text, text.stderr).toMatchObject({ code: 1, signal: null });
      expect(text.stdout).toContain(
        `The record at ${record} is closed with id default, not "other".\nThis is the default path`,
      );

      const wrong = await startHold({ ...env, OPENCLAW_LOG_LEVEL: "wrong" }, ["--no-such-flag"]);
      expect(wrong.code).toBe(1);
      expect(wrong.stderr).toContain("--no-such-flag");
      expect(snapshot(home)).toEqual(before);
    },
    getCliProcessTestTimeout(CHILD_TIMEOUT_MS * 4),
  );
});

describe("which record a real start reads, beside the command", () => {
  const cases = [
    {
      name: "takes a name that only .env has",
      env: {},
      dotenv: true,
      command: "default",
      start: "file",
    },
    {
      name: "keeps a name that is set, though systemd manages it",
      env: {
        OPENCLAW_START_HOLD_FILE: "$HOME/inherited.json",
        OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway.service",
        OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "OPENCLAW_START_HOLD_FILE",
      },
      dotenv: true,
      command: "inherited",
      start: "inherited",
    },
    {
      name: "takes the config value of an empty name",
      env: { OPENCLAW_START_HOLD_FILE: "" },
      dotenv: false,
      command: "default",
      start: "file",
    },
    {
      name: "keeps a name that is set and not managed",
      env: { OPENCLAW_START_HOLD_FILE: "$HOME/inherited.json" },
      dotenv: true,
      command: "inherited",
      start: "inherited",
    },
  ];
  it.each(cases)(
    "$name",
    async ({ env: extra, dotenv, command, start }) => {
      const vars = { OPENCLAW_START_HOLD_FILE: "$HOME/file.json" };
      const { home, state, write, env } = createHome(
        JSON.stringify({ gateway: { mode: "local" }, ...(dotenv ? {} : { env: { vars } }) }),
      );
      write("inherited.json", "inherited");
      const file = write("file.json", "file");
      if (dotenv) {
        fs.writeFileSync(path.join(state, ".env"), `OPENCLAW_START_HOLD_FILE=${file}\n`);
      }
      const inherited = Object.fromEntries(
        Object.entries(extra).map(([key, value]) => [key, value.replace("$HOME", home)]),
      );
      const { stdout } = await runIsolatedModuleScript(
        { ...env, ...inherited },
        `
        const { applyGatewayStartHold, inspectGatewayStartRecord } = await import("./src/infra/gateway-start-hold.ts");
        const { getGatewayStartHold } = await import("./src/process/gateway-work-admission.ts");
        const { selectGatewayRunEnvironment } = await import("./src/cli/gateway-cli/pre-bootstrap.ts");
        const { defaultRuntime } = await import("./src/runtime.ts");
        const command = inspectGatewayStartRecord().id;
        await selectGatewayRunEnvironment({ opts: {}, runtime: defaultRuntime });
        applyGatewayStartHold();
        process.stdout.write("__RESULT__" + JSON.stringify({ command, start: getGatewayStartHold()?.id }));
      `,
        { runtimeRoot: sourceRuntimeRoot, timeoutMs: CHILD_TIMEOUT_MS },
      );
      const result = JSON.parse(stdout.split("__RESULT__")[1]!);
      expect(result).toEqual({ command, start });
    },
    getCliProcessTestTimeout(CHILD_TIMEOUT_MS),
  );
});

// Runs the real "gateway run" up to the point where the start reads its record, then stops.
function gatewayRunUntilStartHold(env: NodeJS.ProcessEnv, port: number) {
  return runIsolatedModuleScript(
    env,
    `
    import { registerHooks } from "node:module";
    globalThis.reportStartHold = (hold) => {
      process.stdout.write("__RESULT__" + JSON.stringify({
        held: hold !== undefined,
        file: hold?.file,
        name: process.env.OPENCLAW_START_HOLD_FILE,
      }) + "\\n");
      process.exit(0);
    };
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const resolved = nextResolve(specifier, context);
        if (!/gateway-start-hold\\.(?:ts|js)$/.test(specifier) || !/run-loop\\.(?:ts|js)$/.test(context.parentURL ?? "")) {
          return resolved;
        }
        const admission = new URL("../process/gateway-work-admission.ts", resolved.url).href;
        return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(
          "import { applyGatewayStartHold as apply } from " + JSON.stringify(resolved.url) + ";" +
          "import { getGatewayStartHold } from " + JSON.stringify(admission) + ";" +
          "export function applyGatewayStartHold() { apply(); reportStartHold(getGatewayStartHold()); }"
        ) };
      },
    });
    const { runCli } = await import("./src/cli/run-main.ts");
    process.argv = [process.execPath, "openclaw", "gateway", "run", "--port", "${port}"];
    await runCli(process.argv);
  `,
    { runtimeRoot: sourceRuntimeRoot, timeoutMs: CHILD_TIMEOUT_MS },
  );
}

describe("gateway run with OPENCLAW_START_HOLD_FILE and .env", () => {
  const managed = "OPENCLAW_SERVICE_MANAGED_ENV_KEYS=OPENCLAW_START_HOLD_FILE\n";
  const other = "OPENCLAW_START_HOLD_FILE=$HOME/open.json\n";
  it.each([
    { name: "another path", named: true, dotenv: managed + other, held: "closed.json" },
    { name: "no path", named: true, dotenv: managed, held: "closed.json" },
    { name: "the only path", named: false, dotenv: managed + other, held: undefined },
    { name: "no path and no name set", named: false, dotenv: managed, held: undefined },
  ])(
    "holds by the name the process started with when .env has $name",
    async ({ named, dotenv, held }) => {
      const { home, state, record, write, env } = createHome(
        JSON.stringify({
          gateway: { mode: "local", auth: { mode: "token", token: "test" } },
          plugins: { enabled: false },
        }),
      );
      // Only the named record is closed: a start that loses the name lets work through.
      for (const file of [record, path.join(home, "open.json")]) {
        fs.writeFileSync(file, JSON.stringify({ version: 1, state: "open", id: "earlier" }));
      }
      const closed = write("closed.json", "update-1");
      fs.writeFileSync(path.join(state, ".env"), dotenv.replace("$HOME", home));
      const { stdout, stderr } = await gatewayRunUntilStartHold(
        {
          ...env,
          INVOCATION_ID: "start-hold-test",
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
          OPENCLAW_SKIP_CHANNELS: "1",
          ...(named ? { OPENCLAW_START_HOLD_FILE: closed } : {}),
        },
        await getFreePort(),
      );
      const result = stdout.split("__RESULT__")[1];
      expect(result, `${stdout}\n${stderr}`).toBeDefined();
      expect(JSON.parse(result!)).toEqual({
        held: held !== undefined,
        ...(held ? { file: path.join(home, held) } : {}),
        ...(named
          ? { name: closed }
          : dotenv.includes("$HOME")
            ? { name: path.join(home, "open.json") }
            : {}),
      });
    },
    getCliProcessTestTimeout(CHILD_TIMEOUT_MS),
  );
});
