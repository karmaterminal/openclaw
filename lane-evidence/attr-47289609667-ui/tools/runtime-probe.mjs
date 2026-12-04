// runtime-probe: proves which runtime executes each Node process in the test run (loaded via NODE_OPTIONS --import).
process.stderr.write(
  `[runtime-probe] pid=${process.pid} execPath=${process.execPath} version=${process.version} bun=${process.versions.bun ?? "none"} argv1=${(process.argv[1] ?? "").slice(-80)}\n`,
);
