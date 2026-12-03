// NODE_OPTIONS preload for the runtime probe run only: every Node process in the run (the shard
// runner, test-projects, vitest, its forked workers, test children) appends one line.
import { appendFileSync } from "node:fs";
const out = process.env.CL38_RUNTIME_PROBE_FILE;
if (out) {
  try {
    appendFileSync(
      out,
      JSON.stringify({
        pid: process.pid,
        ppid: process.ppid,
        execPath: process.execPath,
        version: process.version,
        bun: process.versions.bun ?? null,
        vitestWorkerId: process.env.VITEST_WORKER_ID ?? null,
        vitestPoolId: process.env.VITEST_POOL_ID ?? null,
        argv1: process.argv[1] ?? null,
      }) + "\n",
    );
  } catch {}
}
