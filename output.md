# j13j-v47 resolution

## Ref contract

| Role | Named ref | Full SHA at proof admission | Local/tracking/server |
| --- | --- | --- | --- |
| Product/base | `codeagent/j13-final` | `81cf58553adb0516f7bf6f3a773f004e6b27c001` | equal |
| Safe lane | `codeagent/j13j-v47` | `07a03110204d123f8b2a4d0759dacfc324625cb3` | equal |
| CI/workflow | N/A | N/A | Mode-B forbidden by workorder |
| Presentation | N/A | N/A | presentation push forbidden by workorder |
| Docs/proof | `codeagent/j13j-v47-resolution` | `81cf58553adb0516f7bf6f3a773f004e6b27c001` before this note | equal before note commit; recheck after publication |

The historical upstream drift point is `8695ff13fb513388bbd2c66b630fab11cbea1163`. Its current branch tip is not the authority for this lane.

## Change

Product candidate: `07a03110204d123f8b2a4d0759dacfc324625cb3`, two modified test files only.

- `src/config/sessions/startup-migration.acp.test.ts`: stages a closed v47 agent store from `getOpenClawAgentMigrationSchema(47)`, with a real schema metadata row and an ACP session row. Startup refuses with `gateway.maintenance_required`, never hands off the store, and preserves its file hash.
- `src/state/openclaw-database-preflight.startup-prepared.test.ts`: stages a closed v47 reserved-agent store from the same historical schema. Readiness refuses with `uses schema version 47` and preserves its file hash.
- Both witnesses assert SQLite `user_version` and `schema_meta.schema_version` are 47, and that `schema_meta.min_reader` and `session_recipient_authority` are absent. The existing current-DB rollback cases remain and are named `synthetic stamped-current`.

The schema-history v47 SQL is covered by the adjacent captured-DDL assertion: v46 and v47 did not change SQLite's captured v45 DDL. No production file, `src/skills/**` file, or new test file changed. No `output.md`, `RESOLUTION.md`, or lane note entered the product tree.

## Red and green controls

At exact base HEAD `81cf58553adb0516f7bf6f3a773f004e6b27c001`, the two new test cases were copied into a separate lock-matched clone, each temporarily pointed at the corresponding current-v48-then-stamped-v47 fixture, and run with the repository Vitest wrapper. Both failed for the intended reason: `expected { name: 'min_reader' } to be undefined`. The temporary substitutions were restored. On product successor `07a03110204d123f8b2a4d0759dacfc324625cb3`, both full focused files passed.

| Witness | SHA256 before | SHA256 after | Result |
| --- | --- | --- | --- |
| ACP startup | `d0f444d1e3654918fc7ff2b23a62d30e74b365fec26cb5c67d68f49d10e3f305` | `d0f444d1e3654918fc7ff2b23a62d30e74b365fec26cb5c67d68f49d10e3f305` | maintenance refusal, no handoff |
| Reserved preflight | `f398d47bad222b57d5368ad5450f19d58bf89599625f547123965ca39b7fd5bd` | `f398d47bad222b57d5368ad5450f19d58bf89599625f547123965ca39b7fd5bd` | schema-47 refusal |

The original synthetic cases passed in the same full-file runs. The nearby Doctor row refusing inconsistent v47 metadata with a v48 reader floor passed; the recipient-authority row refusing a v48 store to a v47 reader passed. The writer-version/floor rollback row also passed. Startup registry recovery, integrity, and pending/held siblings passed.

## Validation

Acceptance path: **focused-only**, as required. No Mode-B, Gate 3g, PR, deploy, or presentation push.

- `node scripts/run-vitest.mjs run --config test/vitest/vitest.runtime-config.config.ts --maxWorkers=1 src/config/sessions/startup-migration.acp.test.ts` — 18/18 passed.
- `node scripts/run-vitest.mjs run --config test/vitest/vitest.infra.config.ts --maxWorkers=1 src/state/openclaw-database-preflight.startup-prepared.test.ts` — 18/18 passed.
- `node scripts/run-vitest.mjs run --config test/vitest/vitest.infra.config.ts --maxWorkers=1 src/config/sessions/startup-migration.registry-recovery.test.ts src/state/openclaw-database-preflight.startup-integrity.test.ts` — 28/28 passed.
- `node scripts/run-vitest.mjs run --config test/vitest/vitest.infra.config.ts --maxWorkers=1 src/state/openclaw-agent-db.recipient-authority-migration.test.ts src/state/openclaw-agent-db.checkonce.test.ts -t 'captured SQLite layout|strict SQLite floor|declared reader floor|publishes agent writer version'` — 5/5 selected passed.
- `node scripts/run-vitest.mjs run --config test/vitest/vitest.infra.config.ts --maxWorkers=1 src/flows/doctor-health.update-schema.test.ts -t 'fails closed on a v47 agent store'` — 1/1 selected passed.
- `OPENCLAW_FORMAT_TOOL=oxfmt node scripts/run-format.mts --check` on the two touched files — passed; `git diff --check` — passed.
- `node scripts/run-oxlint.mjs --tsconfig config/tsconfig/oxlint.source.json` on the two touched files — passed in the isolated normal clone, with byte-identical files.
- `node scripts/run-tsgo.mjs -p test/tsconfig/tsconfig.core.test.agents-sessions.json --incremental` and `-p test/tsconfig/tsconfig.core.test.state-logging.json --incremental` — passed in the same clone.

The worktree's original shared dependency symlink was not lock-matched. A separate normal clone at the exact manifest/lock SHA `81cf58553adb0516f7bf6f3a773f004e6b27c001` received a frozen install. The worktree used same-host dependency symlinks for focused Vitest. The lint wrapper's declaration boundary rejected those external links, so lint and tsgo ran in that clone against byte-identical touched files. No `pnpm install` ran inside the linked worktree.

## Uncertainty / handoff

Independent review is **not complete**. The canonical autoreview helper (`source-sha256:ec092712f5a3015e50c3edeb1762895809ee1682d8959c3336c0c6fc9cef43d4`) stopped before model launch because its read-only sandbox cannot execute the available Codex CLI. Copying the standalone binary outside the checkout still failed that sandbox preflight; permissions were not broadened. ClawSweeper local review produced a `result: failed` neutral report for this exact committed range because Codex required API-key login while the seat has ChatGPT login. It yielded no reliable findings. Do not treat either result as clean review or mark the independent-review gate complete.
