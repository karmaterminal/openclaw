# Mechanism: `update-startup*` reds = finite leaf `memory.max` × the update fixture's 1 GiB `os` mock

Both halves are upstream code, byte-identical at `16d33a13`, `7e596ee0` and `151019db`:

- `src/infra/update-fixture.test-support.ts` (`resetUpdateFixtureModules`, upstream #200180, 2026-11-25):
  `vi.spyOn(os, "freemem").mockReturnValue(1024 ** 3); vi.spyOn(os, "totalmem").mockReturnValue(1024 ** 3);`
  with the comment "Routine update fixtures start healthy; pressure cases override these host readings."
  Every `update-startup*.test.ts` `beforeEach` calls it.
- `src/infra/host-memory.ts` `readLeafCgroupMemory` (upstream #206308, 2026-11-27):
  `if (limitBytes > os.totalmem()) { availableBytes = os.freemem(); } else { availableBytes = limit − working set }`.
  Under a finite `memory.max` of 32 GiB and the mocked `os.totalmem() = 1 GiB`, the limit is "larger than the host",
  so `availableBytes = os.freemem() = 1 GiB`. Then `isMemoryPressureHigh()` sees `1 GiB ≤ 0.2 × 32 GiB` and returns
  `true` (the leaf branch, `host-memory.ts:119-125`).
- `src/infra/update-startup-scheduler.ts:45` `check()` returns `60_000` without running the update check when
  `isMemoryPressureHigh()` is true, and `checkRemoteCatalog` (`:82`) likewise. The tests then see no `checkUpdateStatus`
  call (`"vi.fn()" … Number of calls: 0`), no campaign (`expected undefined to be 'countdown'`), a null cache
  (`expected null to deeply equal {…}`) and awaits that never settle (`Test timed out in 120000ms`).

Without a finite limit (`memory.max = max`), `limitBytes` is `Infinity`, `Number.isSafeInteger(Infinity)` is false, the
leaf branch is skipped, the host branch compares the mocked `freemem (1 GiB) ≤ 0.2 × totalmem (1 GiB)` → false, and no
ancestor on this host carries a finite limit → `false`, so the checks run and the tests pass.

## Proof in a diagnostics worktree (`wt-diag`, uncommitted `console.error` lines, never used for counted controls)

`runs/diag1-head-schedule-memmax.log` under `MemoryMax=32G`:

```
[DIAG isMemoryPressureHigh] pid=3121481 result=none limitBytes=34359738368 availableBytes=34299199488 freemem=115136659456 totalmem=130661138432 …   (probe process, no mock)
[DIAG isMemoryPressureHigh] pid=3121664 result=leaf limitBytes=34359738368 availableBytes=1073741824 freemem=1073741824 totalmem=1073741824 leaf=/sys/fs/cgroup/user.slice/…/run-u398253.scope …   (Vitest worker, fixture mock active)
[DIAG update.check] pressure=true
 × |infra| src/infra/update-startup-schedule.test.ts > uses sub-hourly windows, skips clock jumps, and rearms hot schedule changes 171ms
```

The diagnostic patch is `runs/diag-instrumentation.patch`.

## Why the pod is the only place it shows

GitHub-hosted and most developer environments give the test process `memory.max = max`. Every ARC pod in Mode-B carries a
finite `memory.max` (32 GiB on `oc-8cpu-32gb`), so the input is deterministic there, which matches the same four files
being red in 47101179775 and 47289609667. Which tests in a file fail depends on whether the test exercises `check()` or
`checkRemoteCatalog()` without mocking `isMemoryPressureHigh` (the "defers … until constrained memory recovers" test mocks
it and passes in CI and locally).

This corrects the earlier attribution ("F6: memory pressure, `MemoryHigh=800M` reproduction"): the pod did not need to be
under pressure. The attr-47101179775-tooling lane's `MemoryHigh=800M` control reached the same `check()` early return by a
different route (real headroom < 20 % of an 800 MiB limit), and its uncertainty note ("root cause reproduced, not proven;
the pods' own memory.max was 32 GiB") is resolved here: the 32 GiB limit itself is the input.
